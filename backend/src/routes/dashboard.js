const express = require('express');
const { Op, fn, col } = require('sequelize');
const { Asset, Assessment, Reminder, User, AuditLog } = require('../models');
const { authenticate, requirePermission } = require('../middleware/auth');
const { serverError } = require('../utils/httpError');
const { decide } = require('../services/permissionService');

const router = express.Router();
const { apiLimiter } = require('../middleware/rateLimiter');
// Dashboard endpoints are read-only aggregations, not heavy jobs — the normal
// per-user apiLimiter is the right guard (CWE-770). The previous heavyLimiter
// (300/15min) was too tight for a view that the UI loads on every visit.
router.use(apiLimiter);

// Lightweight badge count for the sidebar/header: a single COUNT query instead
// of the ~10 queries of the full dashboard. Polled by the UI, so it must stay cheap.
router.get('/badge', authenticate, requirePermission('dashboard','view','admin','owner','assessor','viewer','it-staff','dpo','employee','management'), async (req, res) => {
  try {
    const overdueReminders = await Reminder.count({
      where: { status: 'overdue' },
      include: [{
        model: Asset,
        where: { status: { [Op.ne]: 'decommissioned' } }
      }]
    });
    res.json({ overdueReminders });
  } catch (e) { serverError(res, e, 'dashboard'); }
});

router.get('/', authenticate, requirePermission('dashboard','view','admin','owner','assessor','viewer','it-staff','dpo','employee','management'), async (req, res) => {
  try {
    const now = new Date();
    const todayStr = now.toISOString().split('T')[0];
    const in30 = new Date(now);
    in30.setDate(in30.getDate() + 30);
    const in30Str = in30.toISOString().split('T')[0];

    // The names of incidents and data subject requests are restricted; without
    // access to the audit log itself they stay out of the activity list.
    const hiddenEntities = ['auth', 'user'];
    if (!(await decide(req.user, 'auditlog', 'view', ['admin', 'assessor']))) hiddenEntities.push('incident', 'subject_request');

    const [
      totalAssets, activeAssets, overdueReminders,
      upcomingReminders, riskDistribution, recentAssessments,
      assetsByClassification, assetsByType, recentActivity, complianceAssets,
    ] = await Promise.all([
      Asset.count({ where: { status: { [Op.ne]: 'decommissioned' } } }),
      Asset.count({ where: { status: 'active' } }),
      Reminder.count({
        where: { status: 'overdue' },
        include: [{
          model: Asset,
          where: { status: { [Op.ne]: 'decommissioned' } }
        }]
      }),
      Reminder.findAll({
        where: { status: 'pending', due_date: { [Op.between]: [todayStr, in30Str] } },
        include: [{
          model: Asset,
          attributes: ['id', 'name', 'type', 'classification'],
          where: { status: { [Op.ne]: 'decommissioned' } }
        }],
        order: [['due_date', 'ASC']],
        limit: 10,
      }),
      Assessment.findAll({
        attributes: ['risk_level', [fn('COUNT', col('Assessment.id')), 'count']],
        where: { is_current: true },
        include: [{
          model: Asset,
          attributes: [],
          where: { status: { [Op.ne]: 'decommissioned' } }
        }],
        group: ['risk_level'],
        raw: true,
      }),
      Assessment.findAll({
        where: { is_current: true },
        include: [
          {
            model: Asset,
            attributes: ['id', 'name', 'type', 'classification'],
            where: { status: { [Op.ne]: 'decommissioned' } }
          },
          { model: User, as: 'assessorUser', attributes: ['id', 'name'] },
        ],
        order: [['assessed_at', 'DESC']],
        limit: 5,
      }),
      Asset.findAll({
        attributes: ['classification', [fn('COUNT', col('id')), 'count']],
        where: { status: 'active' },
        group: ['classification'],
        raw: true,
      }),
      Asset.findAll({
        attributes: ['type', [fn('COUNT', col('id')), 'count']],
        where: { status: 'active' },
        group: ['type'],
        raw: true,
      }),
      AuditLog.findAll({
        // Keine Login/Logout- (auth) und Benutzer-Aktivitaeten im Dashboard,
        // aber alle Aenderungen an Assets, Bewertungen, Erinnerungen etc.
        // Only what the list shows: before/after values and IP addresses belong
        // to the audit log (auditlog.view).
        attributes: ['id', 'action', 'entity_type', 'entity_id', 'entity_name', 'actor_name', 'created_at'],
        where: { entity_type: { [Op.notIn]: hiddenEntities } },
        order: [['created_at', 'DESC']],
        limit: 10,
      }),
      Asset.findAll({
        where: { status: 'active' },
        attributes: ['frameworks'],
        raw: true,
      }),
    ]);

    console.log('[Dashboard] Data fetched:', { totalAssets, activeAssets, riskDistribution, assetsByType });

    // Compliance framework counts
    const fwCounts = { iso27001: 0, nis2: 0, gdpr: 0 };
    let covered = 0;
    
    (complianceAssets || []).forEach(a => {
      let fws = [];
      try {
        fws = Array.isArray(a.frameworks) ? a.frameworks : 
              (typeof a.frameworks === 'string' ? JSON.parse(a.frameworks) : []);
      } catch (e) { fws = []; }
      
      if (!Array.isArray(fws)) fws = [];
      
      if (fws.length > 0) covered++;
      fws.forEach(fw => { if (fwCounts[fw] !== undefined) fwCounts[fw]++; });
    });
    const compliancePct = activeAssets > 0 ? Math.round((covered / activeAssets) * 100) : 0;

    const highRisk = riskDistribution
      .filter(r => ['high', 'critical'].includes(r.risk_level))
      .reduce((s, r) => s + parseInt(r.count), 0);

    // Risk monitoring (3.9.0): counts only, like the risk distribution.
    // A failure here must not take the dashboard down (null = not available).
    const riskMonitoring = await require('../services/riskMonitoringService').monitoringSummary()
      .catch(e => { console.error('[Dashboard] Risk monitoring figures failed:', String(e.message).replace(/[\r\n]+/g, ' ')); return null; });

    res.json({
      riskMonitoring,
      stats: {
        totalAssets, activeAssets, overdueReminders,
        upcomingReminders: upcomingReminders.length,
        highRisk, compliancePct,
      },
      upcomingReminders,
      riskDistribution,
      recentAssessments,
      assetsByClassification,
      assetsByType,
      recentActivity,
      frameworkCoverage: { ...fwCounts, total: activeAssets },
    });
  } catch (e) { serverError(res, e, 'dashboard'); }
});

module.exports = router;
