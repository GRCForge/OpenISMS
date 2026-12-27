'use strict';

/**
 * Who may see, change and delete a task (3.12.0).
 *
 * The permission matrix decides whether a role may edit or delete tasks at all.
 * This module decides on which ones, for every path to a task: the REST routes,
 * the MCP tools, reminders and the risk treatment plan.
 *
 *   view, edit   administrators and assessors, the creator, the assignee, the
 *                members of the assigned group, holders of the assigned role
 *   delete       administrators and assessors, the creator
 *
 * The check always runs on the stored task, before any value of the request is
 * applied: assigning a task to yourself does not give access to it. Internal
 * jobs (task automation, monitoring) do not go through here.
 */

const { hasRole } = require('./accessService');

const EDIT_ROLES = ['admin', 'owner', 'assessor', 'it-staff', 'dpo'];

const isPrivileged = (user) => hasRole(user, 'admin', 'assessor');

// Automated tasks have no creator and the MCP_SECRET user has no id: neither
// null nor 0 may ever match.
const isUser = (user, id) => !!user?.id && !!id && Number(id) === Number(user.id);

const isResponsible = (user, task) =>
  isUser(user, task.assigned_to_id)
  || (!!task.assigned_to_group_id && (user?.groupIds || []).some((g) => Number(g) === Number(task.assigned_to_group_id)))
  || (!!task.assigned_role && hasRole(user, task.assigned_role));

const canEditTask = (user, task) =>
  !!user && !!task && (isPrivileged(user) || isUser(user, task.created_by_id) || isResponsible(user, task));
const canViewTask = canEditTask;
const canDeleteTask = (user, task) =>
  !!user && !!task && (isPrivileged(user) || isUser(user, task.created_by_id));

/**
 * Tasks as JSON with can_edit / can_delete for this user: matrix and record
 * rule together, so the UI offers only what the server accepts.
 */
const withRights = async (user, tasks) => {
  const { decide } = require('./permissionService');
  const [edit, del] = await Promise.all([
    decide(user, 'tasks', 'edit', EDIT_ROLES),
    decide(user, 'tasks', 'delete', EDIT_ROLES),
  ]);
  const one = (task) => ({
    ...(typeof task.toJSON === 'function' ? task.toJSON() : task),
    can_edit: edit && canEditTask(user, task),
    can_delete: del && canDeleteTask(user, task),
  });
  return Array.isArray(tasks) ? tasks.map(one) : one(tasks);
};

/**
 * Close the task behind another record (a review reminder) on behalf of a user.
 * Returns true when the task is closed afterwards, false when it stays open
 * because the user may not edit it, null when there is no such task.
 */
const closeLinkedTask = async (user, taskId) => {
  if (!taskId) return null;
  const { Task } = require('../models');
  const task = await Task.findByPk(taskId);
  if (!task) return null;
  if (['done', 'cancelled'].includes(task.status)) return true;
  if (!canEditTask(user, task)) return false;
  await task.update({ status: 'done', completed_at: new Date(), completed_by_id: user.id || null });
  return true;
};

const EDIT_DENIED = 'Diese Aufgabe können nur Ersteller, Zuständige, Assessoren und Administratoren bearbeiten.';
const DELETE_DENIED = 'Diese Aufgabe können nur Ersteller, Assessoren und Administratoren löschen.';
const VIEW_DENIED = 'Diese Aufgabe können nur Ersteller, Zuständige, Assessoren und Administratoren einsehen.';

module.exports = { canViewTask, canEditTask, canDeleteTask, withRights, closeLinkedTask, EDIT_DENIED, DELETE_DENIED, VIEW_DENIED };
