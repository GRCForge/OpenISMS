const express = require('express');
const { Op } = require('sequelize');
const { sequelize, Asset, Reminder, Notification, User } = require('../models');
const { authenticate } = require('../middleware/auth');
const { serverError } = require('../utils/httpError');
const { decide } = require('../services/permissionService');
const { BUILTIN_ROLES } = require('../services/accessService');

const router = express.Router();
const { apiLimiter } = require('../middleware/rateLimiter');
router.use(apiLimiter);

// Get all notifications (structured)
router.get('/', authenticate, async (req, res) => {
  try {
    const now = new Date();
    const todayStr = now.toISOString().split('T')[0];
    const in30 = new Date(now);
    in30.setDate(in30.getDate() + 30);
    const in30Str = in30.toISOString().split('T')[0];

    // Mark stale reminders (background)
    Reminder.update(
      { status: 'overdue' },
      { where: { status: 'pending', due_date: { [Op.lt]: todayStr } } }
    ).catch(e => console.error(e));

    // Reminders and assessment gaps name assets: same permission as GET
    // /api/reminders. A user without a role only gets their own notifications.
    const seesReminders = await decide(req.user, 'reminders', 'view', BUILTIN_ROLES);

    const [overdueRows, upcomingRows, unassessedAssets, userNotes] = await Promise.all([
      seesReminders ? Reminder.findAll({
        where: { status: 'overdue', dismissed: { [Op.not]: true } },
        include: [{ model: Asset, attributes: ['id', 'name', 'type', 'classification'], where: { status: 'active' } }],
        order: [['due_date', 'ASC']],
      }) : [],
      seesReminders ? Reminder.findAll({
        where: { status: 'pending', due_date: { [Op.between]: [todayStr, in30Str] }, dismissed: { [Op.not]: true } },
        include: [{ model: Asset, attributes: ['id', 'name', 'type', 'classification'], where: { status: 'active' } }],
        order: [['due_date', 'ASC']],
      }) : [],
      // Only the assets with no current assessment — pushed into SQL via an
      // anti-join subquery so we transfer just the gap rows, not every active
      // asset, on this frequently-polled endpoint.
      seesReminders ? Asset.findAll({
        where: {
          status: 'active',
          id: { [Op.notIn]: sequelize.literal('(SELECT asset_id FROM assessments WHERE is_current = true AND asset_id IS NOT NULL)') },
        },
        attributes: ['id', 'name', 'type', 'classification'],
      }) : [],
      Notification.findAll({
        where: { user_id: req.user.id, read: false },
        include: [{ model: User, as: 'actor', attributes: ['name'] }],
        order: [['created_at', 'DESC']],
        limit: 20
      })
    ]);

    const mapReminder = (type) => (r) => ({
      id: r.id,
      type,
      asset_id: r.asset_id,
      asset_name: r.Asset?.name || 'Unbekannt',
      type_label: r.Asset?.type,
      classification: r.Asset?.classification,
      due_date: r.due_date,
    });

    const overdue = overdueRows.map(mapReminder('overdue'));
    const upcoming = upcomingRows.map(mapReminder('upcoming'));
    const neverAssessed = unassessedAssets.map(a => ({
      type: 'never_assessed',
      asset_id: a.id,
      asset_name: a.name,
      type_label: a.type,
      classification: a.classification,
      due_date: null,
    }));

    res.json({
      overdue,
      upcoming,
      neverAssessed,
      mentions: userNotes,
      total: overdue.length + upcoming.length + neverAssessed.length + userNotes.length,
    });
  } catch (e) { serverError(res, e, 'notifications'); }
});

// Mark mention as read
router.patch('/:id/read', authenticate, async (req, res) => {
  try {
    await Notification.update({ read: true }, { where: { id: req.params.id, user_id: req.user.id } });
    res.json({ success: true });
  } catch (e) { serverError(res, e, 'notifications'); }
});

module.exports = router;
