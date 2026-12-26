const express = require('express');
const { fn, col, Op } = require('sequelize');
const { Asset, Risk, Control, Incident, Reminder, ReviewSignOff, User } = require('../models');
const { authenticate, requirePermission } = require('../middleware/auth');
const { serverError } = require('../utils/httpError');
const { auditFromReq } = require('../services/auditService');

const router = express.Router();
const { apiLimiter } = require('../middleware/rateLimiter');
router.use(apiLimiter);

// Aggregierte Kennzahlen fuer das Management-Review (ISO 27001 Kap. 9.3).
router.get('/kpis', authenticate, requirePermission('review','view','admin','owner','assessor','viewer','it-staff','dpo','employee','management'), async (req, res) => {
  try {
    const [
      totalAssets, activeAssets,
      risksByLevel, risksByStatus, acceptedSignedOff, totalRisks,
      controlsByStatus, totalControls,
      incidentsBySeverity, openIncidents, nis2Incidents, totalIncidents,
      overdueReviews,
    ] = await Promise.all([
      Asset.count(),
      Asset.count({ where: { status: 'active' } }),
      Risk.findAll({ attributes: ['inherent_level', [fn('COUNT', col('id')), 'count']], group: ['inherent_level'], raw: true }),
      Risk.findAll({ attributes: ['status', [fn('COUNT', col('id')), 'count']], group: ['status'], raw: true }),
      Risk.count({ where: { status: 'accepted', accepted_by_id: { [Op.ne]: null } } }),
      Risk.count(),
      Control.findAll({ attributes: ['status', [fn('COUNT', col('id')), 'count']], group: ['status'], raw: true }),
      Control.count(),
      Incident.findAll({ where: { deleted: false }, attributes: ['severity', [fn('COUNT', col('id')), 'count']], group: ['severity'], raw: true }),
      Incident.count({ where: { deleted: false, status: { [Op.notIn]: ['resolved', 'closed'] } } }),
      Incident.count({ where: { deleted: false, nis2_reportable: true } }),
      Incident.count({ where: { deleted: false } }),
      Reminder.count({ where: { status: 'overdue' } }),
    ]);

    const toMap = (rows, key) => rows.reduce((m, r) => { m[r[key]] = parseInt(r.count); return m; }, {});
    const implemented = toMap(controlsByStatus, 'status').implemented || 0;
    const soaCoverage = totalControls ? Math.round((implemented / totalControls) * 100) : 0;

    res.json({
      generatedAt: new Date(),
      assets: { total: totalAssets, active: activeAssets },
      risks: { total: totalRisks, byLevel: toMap(risksByLevel, 'inherent_level'), byStatus: toMap(risksByStatus, 'status'), acceptedSignedOff },
      soa: { total: totalControls, byStatus: toMap(controlsByStatus, 'status'), coverage: soaCoverage },
      incidents: { total: totalIncidents, open: openIncidents, nis2: nis2Incidents, bySeverity: toMap(incidentsBySeverity, 'severity') },
      reviews: { overdue: overdueReviews },
    });
  } catch (e) { serverError(res, e, 'review'); }
});

router.get('/sign-offs', authenticate, requirePermission('review','view','admin','owner','assessor','viewer','it-staff','dpo','employee','management'), async (req, res) => {
  try {
    const signOffs = await ReviewSignOff.findAll({
      include: [{ model: User, as: 'approvedBy', attributes: ['id', 'name', 'email'] }],
      order: [['approved_at', 'DESC']],
    });
    res.json(signOffs);
  } catch (e) { serverError(res, e, 'review'); }
});

router.post('/sign-off', authenticate, requirePermission('review','sign_off','admin','assessor'), async (req, res) => {
  try {
    const { report_date, notes } = req.body;
    const signOff = await ReviewSignOff.create({
      report_date: report_date || new Date().toISOString().slice(0, 10),
      approved_by_id: req.user.id,
      approved_at: new Date(),
      notes,
    });
    await auditFromReq(req, 'create', 'review_signoff', signOff.id, `Management Review ${signOff.report_date}`, { notes });
    const full = await ReviewSignOff.findByPk(signOff.id, {
      include: [{ model: User, as: 'approvedBy', attributes: ['id', 'name', 'email'] }],
    });
    res.status(201).json(full);
  } catch (e) { serverError(res, e, 'review'); }
});

module.exports = router;
