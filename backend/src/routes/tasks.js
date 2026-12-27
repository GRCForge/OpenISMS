const router = require('express').Router();
const { apiLimiter } = require('../middleware/rateLimiter');
router.use(apiLimiter);
const { Task, User, Group, GroupMember, Notification, Asset, Risk, Incident, Training, AiSystem, SubjectRequest } = require('../models');
const { authenticate, requirePermission } = require('../middleware/auth');
const taskAccess = require('../services/taskAccess');
const { serverError, requestError } = require('../utils/httpError');
const { auditFromReq } = require('../services/auditService');
const { Op } = require('sequelize');

// Maps each related_type to the model and the condition that means "record still exists/active".
// Used by the orphan-cleanup endpoints.
const ORPHAN_CHECKS = {
  asset:          { model: Asset,          where: { status: 'active' } },
  risk:           { model: Risk,           where: {} },
  incident:       { model: Incident,       where: { deleted: { [Op.ne]: true } } },
  training:       { model: Training,       where: {} },
  ai_system:      { model: AiSystem,       where: {} },
  subject_request:{ model: SubjectRequest, where: {} },
};

router.use(authenticate);

// Vom Client schreibbare Felder (Mass-Assignment-Schutz, utils/massAssignment.js).
const { pick } = require('../utils/massAssignment');
const TASK_WRITABLE = [
  'title', 'description', 'status', 'priority', 'due_date',
  'assigned_to_id', 'assigned_to_group_id', 'assigned_role', 'related_type', 'related_id', 'tags',
];

const taskInclude = [
  { model: User, as: 'assignee', attributes: ['id', 'name', 'email'] },
  { model: User, as: 'createdBy', attributes: ['id', 'name'] },
  { model: User, as: 'completedBy', attributes: ['id', 'name'] },
  { model: Group, as: 'assignedGroup', attributes: ['id', 'name', 'color'],
    include: [{ model: User, as: 'members', attributes: ['id', 'name', 'email'], through: { attributes: [] } }] },
];

// Notify all group members except the actor
async function notifyGroupMembers(groupId, excludeUserId, actorId, title, content, link) {
  const members = await GroupMember.findAll({ where: { group_id: groupId } });
  const inserts = members
    .filter(m => m.user_id !== excludeUserId)
    .map(m => ({ user_id: m.user_id, actor_id: actorId, type: 'assignment', title, content, link, read: false }));
  if (inserts.length > 0) await Notification.bulkCreate(inserts);
}

// Returns the set of asset IDs that are inactive or decommissioned, for task filtering.
async function getInactiveAssetIds() {
  const inactiveAssets = await Asset.findAll({
    where: { status: { [Op.in]: ['inactive', 'decommissioned'] } },
    attributes: ['id'],
    raw: true,
  });
  return new Set(inactiveAssets.map(a => a.id));
}

// List tasks with optional filters
router.get('/', requirePermission('tasks','view','admin','owner','assessor','viewer','it-staff','dpo','employee','management'), async (req, res) => {
  try {
    const where = {};
    if (req.query.status) where.status = req.query.status;
    if (req.query.priority) where.priority = req.query.priority;
    if (req.query.assigned_to_id) where.assigned_to_id = req.query.assigned_to_id;
    if (req.query.assigned_to_group_id) where.assigned_to_group_id = req.query.assigned_to_group_id;
    if (req.query.related_type) where.related_type = req.query.related_type;
    if (req.query.related_id) where.related_id = req.query.related_id;
    if (req.query.overdue === 'true') {
      where.due_date = { [Op.lt]: new Date().toISOString().slice(0, 10) };
      where.status = { [Op.notIn]: ['done', 'cancelled'] };
    } else if (req.query.all !== 'true') {
      const limit = new Date();
      limit.setDate(limit.getDate() + 28);
      const limitStr = limit.toISOString().slice(0, 10);
      where[Op.or] = [{ due_date: { [Op.lte]: limitStr } }, { due_date: null }];
    }
    let tasks = await Task.findAll({ where, include: taskInclude, order: [['due_date', 'ASC'], ['priority', 'DESC']] });

    // Exclude tasks linked to inactive or decommissioned assets
    const inactiveAssetIds = await getInactiveAssetIds();
    if (inactiveAssetIds.size > 0) {
      tasks = tasks.filter(t => !(t.related_type === 'asset' && inactiveAssetIds.has(t.related_id)));
    }

    res.json(await taskAccess.withRights(req.user, tasks));
  } catch (e) { serverError(res, e, 'tasks'); }
});

// My tasks — includes tasks directly assigned AND group tasks for user's groups
router.get('/my', authenticate, requirePermission('tasks','view','admin','owner','assessor','viewer','it-staff','dpo','employee','management'), async (req, res) => {
  try {
    // Get the groups this user belongs to
    const memberOf = await GroupMember.findAll({ where: { user_id: req.user.id } });
    const groupIds = memberOf.map(m => m.group_id);

    const orConditions = [{ assigned_to_id: req.user.id }];
    if (groupIds.length > 0) orConditions.push({ assigned_to_group_id: { [Op.in]: groupIds } });

    let tasks = await Task.findAll({
      where: { [Op.or]: orConditions, status: { [Op.notIn]: ['done', 'cancelled'] } },
      include: taskInclude,
      order: [['due_date', 'ASC']],
    });

    // Exclude tasks linked to inactive or decommissioned assets
    const inactiveAssetIds = await getInactiveAssetIds();
    if (inactiveAssetIds.size > 0) {
      tasks = tasks.filter(t => !(t.related_type === 'asset' && inactiveAssetIds.has(t.related_id)));
    }

    res.json(await taskAccess.withRights(req.user, tasks));
  } catch (e) { serverError(res, e, 'tasks'); }
});

// Stats
router.get('/stats', authenticate, requirePermission('tasks','view','admin','owner','assessor','viewer','it-staff','dpo','employee','management'), async (req, res) => {
  try {
    // Exclude tasks linked to inactive or decommissioned assets from stats
    const inactiveAssetIds = await getInactiveAssetIds();
    // NOT (related_type = 'asset' AND related_id IN (...)) = related_type != 'asset' OR related_id NOT IN (...)
    const activeAssetFilter = inactiveAssetIds.size > 0 ? {
      [Op.or]: [
        { related_type: { [Op.ne]: 'asset' } },
        { related_type: null },
        { related_id: { [Op.notIn]: [...inactiveAssetIds] } },
      ]
    } : {};

    const [open, in_progress, done, overdue] = await Promise.all([
      Task.count({ where: { status: 'open', ...activeAssetFilter } }),
      Task.count({ where: { status: 'in_progress', ...activeAssetFilter } }),
      Task.count({ where: { status: 'done', ...activeAssetFilter } }),
      Task.count({ where: { status: { [Op.notIn]: ['done', 'cancelled'] }, due_date: { [Op.lt]: new Date().toISOString().slice(0, 10) }, ...activeAssetFilter } }),
    ]);
    res.json({ open, in_progress, done, overdue });
  } catch (e) { serverError(res, e, 'tasks'); }
});

// Count orphaned tasks (admin only) — safe preview before purge
router.get('/orphaned-count', authenticate, requirePermission('tasks','maintenance','admin'), async (req, res) => {
  try {
    let total = 0;
    for (const [relType, { model, where }] of Object.entries(ORPHAN_CHECKS)) {
      const activeTasks = await Task.findAll({
        where: { related_type: relType, status: { [Op.notIn]: ['done', 'cancelled'] } },
        attributes: ['id', 'related_id'],
        raw: true,
      });
      if (!activeTasks.length) continue;
      const ids = [...new Set(activeTasks.map(t => t.related_id))];
      const existing = await model.findAll({ where: { id: { [Op.in]: ids }, ...where }, attributes: ['id'], raw: true });
      const existingSet = new Set(existing.map(r => r.id));
      total += activeTasks.filter(t => !existingSet.has(t.related_id)).length;
    }
    res.json({ count: total });
  } catch (e) { serverError(res, e, 'tasks'); }
});

// Purge orphaned tasks (admin only) — deletes tasks whose related object no longer exists
router.delete('/orphaned', authenticate, requirePermission('tasks','maintenance','admin'), async (req, res) => {
  try {
    let purged = 0;
    for (const [relType, { model, where }] of Object.entries(ORPHAN_CHECKS)) {
      const activeTasks = await Task.findAll({
        where: { related_type: relType, status: { [Op.notIn]: ['done', 'cancelled'] } },
        attributes: ['id', 'related_id'],
        raw: true,
      });
      if (!activeTasks.length) continue;
      const ids = [...new Set(activeTasks.map(t => t.related_id))];
      const existing = await model.findAll({ where: { id: { [Op.in]: ids }, ...where }, attributes: ['id'], raw: true });
      const existingSet = new Set(existing.map(r => r.id));
      const orphanIds = activeTasks.filter(t => !existingSet.has(t.related_id)).map(t => t.id);
      if (orphanIds.length) {
        await Task.destroy({ where: { id: { [Op.in]: orphanIds } } });
        purged += orphanIds.length;
      }
    }
    await auditFromReq(req, 'delete', 'task', null, 'Purge orphaned tasks', { purged });
    res.json({ purged });
  } catch (e) { serverError(res, e, 'tasks'); }
});

// Get single task (verify user has access)
router.get('/:id', authenticate, requirePermission('tasks','view','admin','owner','assessor','viewer','it-staff','dpo','employee','management'), async (req, res) => {
  try {
    const task = await Task.findByPk(req.params.id, { include: taskInclude });
    if (!task) return res.status(404).json({ error: 'Not found' });
    if (!taskAccess.canViewTask(req.user, task)) return res.status(403).json({ error: taskAccess.VIEW_DENIED });
    res.json(await taskAccess.withRights(req.user, task));
  } catch (e) { serverError(res, e, 'tasks'); }
});

// Create task
router.post('/', requirePermission('tasks','create','admin','owner','assessor','it-staff','dpo'), async (req, res) => {
  try {
    // Nur Formularfelder; created_by_id/completed_* setzt der Server.
    const payload = { ...pick(req.body, TASK_WRITABLE), created_by_id: req.user.id };
    // Mutually exclusive: group assignment clears user assignment and vice versa
    if (payload.assigned_to_group_id) payload.assigned_to_id = null;
    else if (payload.assigned_to_id) payload.assigned_to_group_id = null;

    const task = await Task.create(payload);

    // Notify all group members when assigned to a group
    if (task.assigned_to_group_id) {
      const group = await Group.findByPk(task.assigned_to_group_id);
      await notifyGroupMembers(
        task.assigned_to_group_id, req.user.id, req.user.id,
        `New group task: ${task.title}`,
        `${req.user.name} assigned a new task to group "${group?.name}"`,
        `/tasks`
      );
    }

    await auditFromReq(req, 'create', 'task', task.id, task.title, {
      description: task.description, status: task.status, priority: task.priority,
      due_date: task.due_date, assigned_to_id: task.assigned_to_id,
      assigned_to_group_id: task.assigned_to_group_id, assigned_role: task.assigned_role,
      related_type: task.related_type, related_id: task.related_id, tags: task.tags,
    });
    const full = await Task.findByPk(task.id, { include: taskInclude });
    res.status(201).json(await taskAccess.withRights(req.user, full));
  } catch (e) { requestError(res, e, 'tasks'); }
});

// Update task
router.put('/:id', authenticate, requirePermission('tasks','edit','admin','owner','assessor','it-staff','dpo'), async (req, res) => {
  try {
    const task = await Task.findByPk(req.params.id);
    if (!task) return res.status(404).json({ error: 'Not found' });
    // The stored task decides, never the assignment in the request body.
    if (!taskAccess.canEditTask(req.user, task)) return res.status(403).json({ error: taskAccess.EDIT_DENIED });

    const fields = [
      'title', 'description', 'status', 'priority', 'due_date',
      'assigned_to_id', 'assigned_to_group_id', 'assigned_role', 'related_type', 'related_id', 'tags',
    ];
    const before = {};
    fields.forEach(f => { before[f] = task[f]; });

    // Nur Formularfelder; completed_at/completed_by_id/created_by_id setzt der Server.
    const updates = pick(req.body, TASK_WRITABLE);

    // Group task completion: first member to mark done completes it for all
    const isCompletingNow = updates.status === 'done' && task.status !== 'done';
    if (isCompletingNow) {
      updates.completed_at = new Date();
      updates.completed_by_id = req.user.id;

      // Notify other group members that the task is done
      if (task.assigned_to_group_id) {
        const group = await Group.findByPk(task.assigned_to_group_id);
        await notifyGroupMembers(
          task.assigned_to_group_id, req.user.id, req.user.id,
          `Group task completed: ${task.title}`,
          `${req.user.name} marked task "${task.title}" of group "${group?.name}" as done`,
          `/tasks`
        );
      }
    }

    // Mutually exclusive assignment
    if (updates.assigned_to_group_id) updates.assigned_to_id = null;
    else if (updates.assigned_to_id != null && updates.assigned_to_group_id === undefined) {
      // Keep existing group unless explicitly clearing
    }

    // Notify new group members if group assignment changed
    if (updates.assigned_to_group_id && updates.assigned_to_group_id !== task.assigned_to_group_id) {
      const group = await Group.findByPk(updates.assigned_to_group_id);
      await notifyGroupMembers(
        updates.assigned_to_group_id, req.user.id, req.user.id,
        `Task assigned: ${task.title}`,
        `${req.user.name} assigned task "${task.title}" to group "${group?.name}"`,
        `/tasks`
      );
    }

    await task.update(updates);

    const after = {};
    fields.forEach(f => { after[f] = task[f]; });
    await auditFromReq(req, 'update', 'task', task.id, task.title, { before, after });
    const full = await Task.findByPk(task.id, { include: taskInclude });
    res.json(await taskAccess.withRights(req.user, full));
  } catch (e) { requestError(res, e, 'tasks'); }
});



// Delete task
router.delete('/:id', authenticate, requirePermission('tasks','delete','admin','owner','assessor','it-staff','dpo'), async (req, res) => {
  try {
    const task = await Task.findByPk(req.params.id);
    if (!task) return res.status(404).json({ error: 'Not found' });
    if (!taskAccess.canDeleteTask(req.user, task)) return res.status(403).json({ error: taskAccess.DELETE_DENIED });
    const title = task.title;
    await task.destroy();
    await auditFromReq(req, 'delete', 'task', req.params.id, title, {});
    res.json({ ok: true });
  } catch (e) { serverError(res, e, 'tasks'); }
});

module.exports = router;
