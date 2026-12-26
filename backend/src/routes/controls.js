const express = require('express');
const { Op, fn, col } = require('sequelize');
const { Control, Policy, Iso27001Control } = require('../models');
const { authenticate, requirePermission } = require('../middleware/auth');
const { serverError, requestError } = require('../utils/httpError');
const { setFilter } = require('../utils/queryFilters');
const { auditFromReq } = require('../services/auditService');
const { escapeLike } = require('../utils/sqlUtils');
const { onlyRoles } = require('../services/accessService');

// Maps controls.status → iso27001_controls.implementation_status
const SOA_TO_ISO = {
  implemented: 'implemented',
  not_applicable: 'not_applicable',
  planned: 'in_progress',
};

const router = express.Router();
const { apiLimiter } = require('../middleware/rateLimiter');
router.use(apiLimiter);

const includeAll = [
  { model: Policy, as: 'policies', through: { attributes: [] } },
];
// Contracts are hidden from users who are only IT staff or viewers (as in GET /api/policies).
const seesNoContracts = (user) => onlyRoles(user, 'it-staff', 'viewer');
const includeFor = (user) => (seesNoContracts(user)
  ? [{ ...includeAll[0], where: { category: { [Op.ne]: 'contract' } }, required: false }]
  : includeAll);

// SoA-Zusammenfassung (Abdeckung nach Status/Framework)
router.get('/stats', authenticate, requirePermission('controls','view','admin','owner','assessor','viewer','it-staff','dpo','employee','management'), async (req, res) => {
  try {
    const byStatus = await Control.findAll({ attributes: ['status', [fn('COUNT', col('id')), 'count']], group: ['status'], raw: true });
    const byFramework = await Control.findAll({ attributes: ['framework', [fn('COUNT', col('id')), 'count']], group: ['framework'], raw: true });
    res.json({ total: await Control.count(), byStatus, byFramework });
  } catch (e) { serverError(res, e, 'controls'); }
});

router.get('/', authenticate, requirePermission('controls','view','admin','owner','assessor','viewer','it-staff','dpo','employee','management'), async (req, res) => {
  try {
    const { framework, status, type, search } = req.query;
    const where = {};
    setFilter(where, 'framework', framework);
    setFilter(where, 'status', status);
    setFilter(where, 'type', type);
    if (search) where[Op.or] = [{ code: { [Op.iLike]: `%${escapeLike(search)}%` } }, { title: { [Op.iLike]: `%${escapeLike(search)}%` } }];
    const controls = await Control.findAll({ where, include: includeFor(req.user), order: [['framework', 'ASC'], ['code', 'ASC']] });
    res.json(controls);
  } catch (e) { serverError(res, e, 'controls'); }
});

// The list replaces the linked policies. A user who does not see contracts did not
// get them in the form either, so linked contracts stay instead of being removed.
const applyLinks = async (control, body, user) => {
  if (!Array.isArray(body.policy_ids)) return;
  const hidden = seesNoContracts(user)
    ? await control.getPolicies({ where: { category: 'contract' }, attributes: ['id'], joinTableAttributes: [] })
    : [];
  await control.setPolicies([...new Set([...body.policy_ids.map(Number), ...hidden.map((p) => p.id)])]);
};

// SoA-Pflege: Status + Begruendung (Anwendbarkeit)
router.put('/:id', authenticate, requirePermission('controls','edit','admin','assessor','it-staff'), async (req, res) => {
  try {
    const control = await Control.findByPk(req.params.id);
    if (!control) return res.status(404).json({ error: 'Not found' });
    const { status, applicability_justification, title, description, type, policy_ids } = req.body;
    const before = { status: control.status };
    await control.update({
      ...(status !== undefined && { status }),
      ...(applicability_justification !== undefined && { applicability_justification }),
      ...(title !== undefined && { title }),
      ...(description !== undefined && { description }),
      ...(type !== undefined && { type }),
    });
    if (policy_ids !== undefined) await applyLinks(control, req.body, req.user);
    // Sync status back to module-specific table (best-effort)
    if (status !== undefined && control.framework === 'iso27001' && control.code && SOA_TO_ISO[status]) {
      Iso27001Control.update(
        { implementation_status: SOA_TO_ISO[status] },
        { where: { ref: control.code } }
      ).catch(() => {});
    }
    await auditFromReq(req, 'update', 'control', control.id, `${control.code} ${control.title}`, { before, after: { status: control.status } });
    const full = await Control.findByPk(control.id, { include: includeFor(req.user) });
    res.json(full);
  } catch (e) { requestError(res, e, 'controls'); }
});

// Eigene (custom) Massnahme anlegen
router.post('/', authenticate, requirePermission('controls','create','admin'), async (req, res) => {
  try {
    const { code, title, description, type, status, policy_ids } = req.body;
    if (!title) return res.status(400).json({ error: 'Titel ist erforderlich' });
    const control = await Control.create({ framework: 'custom', code: code || null, title, description, type: type || 'organizational', status: status || 'planned' });
    if (policy_ids) await applyLinks(control, req.body, req.user);
    await auditFromReq(req, 'create', 'control', control.id, control.title, {});
    const full = await Control.findByPk(control.id, { include: includeFor(req.user) });
    res.status(201).json(full);
  } catch (e) { requestError(res, e, 'controls'); }
});

router.delete('/:id', authenticate, requirePermission('controls','delete','admin'), async (req, res) => {
  try {
    const control = await Control.findByPk(req.params.id);
    if (!control) return res.status(404).json({ error: 'Not found' });
    if (control.framework !== 'custom') return res.status(400).json({ error: 'Nur eigene (custom) Maßnahmen können gelöscht werden.' });
    await control.destroy();
    await auditFromReq(req, 'delete', 'control', control.id, control.title, {});
    res.json({ message: 'Control deleted' });
  } catch (e) { serverError(res, e, 'controls'); }
});

router.post('/bulk-delete', authenticate, requirePermission('controls','delete','admin'), async (req, res) => {
  try {
    const { ids } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ error: 'Ungültige IDs' });
    }
    const controls = await Control.findAll({ where: { id: ids } });
    if (controls.length === 0) {
      return res.status(404).json({ error: 'Keine Maßnahmen gefunden' });
    }
    const nonCustom = controls.filter(c => c.framework !== 'custom');
    if (nonCustom.length > 0) {
      return res.status(400).json({ error: 'Nur eigene (custom) Maßnahmen können gelöscht werden.' });
    }
    for (const control of controls) {
      await control.destroy();
      await auditFromReq(req, 'delete', 'control', control.id, control.title, {});
    }
    res.json({ message: `${controls.length} Maßnahmen gelöscht` });
  } catch (e) { serverError(res, e, 'controls'); }
});

module.exports = router;
