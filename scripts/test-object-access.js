#!/usr/bin/env node
'use strict';

/**
 * Tests for v3.12.0: access to single records.
 *
 * The real routes and the real MCP server run in an Express app; the models are
 * the real ones, only their finders and writers are replaced. No database, no
 * network. scripts/test-object-access-db.js covers the same on PostgreSQL,
 * including the schema upgrade.
 *
 *  - a reset password revokes the API tokens (reset link, administrator, MCP), a
 *    voluntary change reports how many stay valid, inactive users are refused
 *  - tasks: who may view, edit and delete which task; the stored task decides
 *  - indirect paths to a task: MCP tools, reminders, risk treatment plan
 *  - documents of pentests, audits and AI systems: visibility, module switch,
 *    contracts, foreign parents, orphaned documents, categories
 *
 * Run: node scripts/test-object-access.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const BACKEND = path.join(__dirname, '..', 'backend');
const src = (...p) => require(path.join(BACKEND, 'src', ...p));
const dep = (name) => require(require.resolve(name, { paths: [BACKEND] }));

const UPLOADS = fs.mkdtempSync(path.join(os.tmpdir(), 'isms-access-'));
const MCP_KEY = 'access-key-for-tests-only-'.padEnd(40, 'x');
Object.assign(process.env, {
  JWT_SECRET: process.env.JWT_SECRET || 'access-secret-for-tests-only',
  ENCRYPTION_KEY: process.env.ENCRYPTION_KEY || 'access-encryption-key-for-tests',
  UPLOAD_DIR: UPLOADS, APP_URL: 'https://isms.example.test',
  MCP_SECRET: MCP_KEY, MCP_SECRET_ROLE: 'it-staff',
});

// Every role comes from groups; the test users carry theirs directly. Patched
// before anything else loads, because the other modules take the function by value.
const access = src('services', 'accessService');
const realAttach = access.attachAccess;
const GRANTS = {};
const GROUPS = {};
access.attachAccess = async (user) => {
  if (!user || user.technical) return realAttach(user);
  const grants = GRANTS[user.id] || [];
  for (const [k, value] of Object.entries({ accessGrants: grants, roles: access.rolesOfGrants(grants), groupIds: GROUPS[user.id] || [] })) {
    Object.defineProperty(user, k, { value, enumerable: false, configurable: true, writable: true });
  }
  return user;
};
const MODULES = { pentest: true, ai_act: true, bsi_grundschutz: true, dsgvo: true };

const M = src('models');
M.Setting.findByPk = async (key) => (key === 'modules' ? { value: { ...MODULES } } : null);
const { requireModule, invalidateModulesCache } = src('middleware', 'modules');
const setModule = (key, on) => { MODULES[key] = on; invalidateModulesCache(); };
const { Op, Model } = dep('sequelize');
const jwt = dep('jsonwebtoken');
const express = dep('express');

M.sequelize.query = async () => [];
let inTransaction = 0;
M.sequelize.transaction = async (a, b) => { inTransaction++; try { return await (b || a)({ LOCK: {} }); } finally { inTransaction--; } };

const USERS = { admin: 1, assessor: 2, owner: 3, viewer: 4, 'it-staff': 5, employee: 6, dpo: 7, it2: 8 };
const GROUP = 70;
const users = {};
for (const [name, id] of Object.entries(USERS)) {
  users[id] = M.User.build({ id, name, email: `${name}@example.test`, role: 'none', active: true, last_seen_at: new Date(), password_hash: 'x' }, { isNewRecord: false });
  GRANTS[id] = [{ system_role: name === 'it2' ? 'it-staff' : name }];
}
GROUPS[USERS.it2] = [GROUP];
M.User.findByPk = async (id) => users[id] || null;
Model.prototype.save = async function save() { return this; };
Model.prototype.update = async function update(values) {
  this.set(Object.fromEntries(Object.entries(values).filter(([, v]) => v !== undefined))); // like the real one
  return this;
};
Model.prototype.reload = async function reload() { return this; };
const audit = [];
M.AuditLog.create = async (values) => { audit.push(values); return M.AuditLog.build({ id: audit.length, created_at: new Date(), ...values }); };

let server;
let base;
before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/auth', src('routes', 'auth'));
  app.use('/api/users', src('routes', 'users'));
  app.use('/api/tasks', src('routes', 'tasks'));
  app.use('/api/reminders', src('routes', 'reminders'));
  app.use('/api/assets/:assetId/documents', src('routes', 'documents'));
  app.use('/api/pentests/:pentestId/documents', requireModule('pentest'), src('routes', 'documents'));
  app.use('/api/compliance/audits/:auditId/documents', src('routes', 'documents'));
  app.use('/api/ai-act/:aiSystemId/documents', requireModule('ai_act'), src('routes', 'documents'));
  app.use('/api/documents/:subjectId/analyze', src('routes', 'documentAnalysis').forDocument);
  app.use('/mcp', src('mcp', 'server').createMcpRouter());
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.close();
  server.closeAllConnections();
  fs.rmSync(UPLOADS, { recursive: true, force: true });
});

const session = (who) => jwt.sign({ id: USERS[who] }, process.env.JWT_SECRET);
const call = async (token, method, url, body) => {
  const form = body instanceof FormData;
  const res = await fetch(base + url, {
    method, body: form || !body ? body : JSON.stringify(body),
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body && !form ? { 'content-type': 'application/json' } : {}) },
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, text, json };
};
const rest = (who, ...args) => call(session(who), ...args);
const rpc = async (token, message, sessionId) => {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', ...message }),
    headers: {
      'content-type': 'application/json', accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}`, ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
    },
  });
  const data = (await res.text()).split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6))).pop();
  return { status: res.status, sessionId: res.headers.get('mcp-session-id'), data };
};
const INIT = { id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } } };
const tool = async (who, name, args = {}) => {
  const token = who === 'secret' ? MCP_KEY : session(who);
  const { sessionId } = await rpc(token, INIT);
  await rpc(token, { method: 'notifications/initialized' }, sessionId);
  const { data } = await rpc(token, { id: 2, method: 'tools/call', params: { name, arguments: args } }, sessionId);
  assert.ok(data?.result, `${name}: ${JSON.stringify(data?.error)}`);
  return { error: !!data.result.isError, text: data.result.content[0].text };
};
const stub = (t, model, methods) => { for (const [k, fn] of Object.entries(methods)) t.mock.method(model, k, fn); };

// ─── API tokens and passwords ────────────────────────────────────────────────

const PASSWORD = 'New-Passw0rd-for-tests!';
const tokenStub = (t, n = 2) => {
  const seen = { destroyed: [] };
  stub(t, M.ApiToken, {
    destroy: async (q) => { seen.destroyed.push({ user: q.where.user_id, transaction: !!q.transaction && inTransaction > 0 }); return n; },
    count: async (q) => { seen.count = q.where; return n; },
  });
  return seen;
};

test('reset link: all API tokens go with the password, in one transaction', async (t) => {
  const seen = tokenStub(t);
  stub(t, M.User, { findOne: async () => users[USERS.viewer] });
  audit.length = 0;
  const res = await call(null, 'POST', '/api/auth/reset-password', { token: 'link', new_password: PASSWORD });
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(seen.destroyed, [{ user: USERS.viewer, transaction: true }]);
  assert.equal(audit.at(-1).details.api_tokens_revoked, 2);
});

test('administrator reset (REST and MCP) revokes the API tokens, other edits do not', async (t) => {
  const seen = tokenStub(t, 3);
  audit.length = 0;
  const res = await rest('admin', 'PUT', `/api/users/${USERS.viewer}`, { password: PASSWORD });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.api_tokens_revoked, 3);
  assert.equal(audit.find((a) => a.action === 'change_password').details.api_tokens_revoked, 3);
  assert.equal((await tool('admin', 'isms_update_user', { id: USERS.viewer, password: PASSWORD })).error, false);
  assert.equal(audit.at(-1).details.api_tokens_revoked, 3);
  assert.deepEqual(seen.destroyed, Array(2).fill({ user: USERS.viewer, transaction: true }));

  await rest('admin', 'PUT', `/api/users/${USERS.viewer}`, { department: 'D' });
  await tool('admin', 'isms_update_user', { id: USERS.viewer, department: 'D' });
  assert.equal(seen.destroyed.length, 2);
  assert.doesNotMatch(JSON.stringify(audit), /isms_api_|\$2[aby]\$/, 'no values in the audit log');
  users[USERS.viewer].password_changed_at = null;
});

test('a voluntary password change keeps the tokens and reports them', async (t) => {
  const seen = tokenStub(t, 2);
  stub(t, users[USERS.owner], { validatePassword: async () => true });
  const res = await rest('owner', 'POST', '/api/auth/change-password', { current_password: 'x', new_password: PASSWORD });
  users[USERS.owner].password_changed_at = null;
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.active_api_tokens, 2);
  assert.deepEqual(seen.destroyed, []);
  assert.equal(seen.count.user_id, USERS.owner);
  assert.equal(seen.count[Op.or][0].expires_at, null, 'expired tokens are not counted');
});

test('API tokens of inactive users are refused by REST and MCP', async (t) => {
  const token = `isms_api_${'a'.repeat(64)}`;
  stub(t, M.ApiToken, { findOne: async () => ({ user_id: USERS.viewer, expires_at: null }) });
  stub(t, M.Task, { count: async () => 0 });
  assert.equal((await call(token, 'GET', '/api/auth/me')).status, 200);
  users[USERS.viewer].active = false;
  try {
    assert.equal((await call(token, 'GET', '/api/auth/me')).status, 401);
    assert.equal((await rpc(token, INIT)).status, 401);
  } finally { users[USERS.viewer].active = true; }
});

// ─── Tasks ───────────────────────────────────────────────────────────────────

const TASKS = {
  foreign: { created_by_id: USERS.admin, assigned_to_id: USERS.assessor },
  created: { created_by_id: USERS['it-staff'], assigned_to_id: USERS.assessor },
  assigned: { created_by_id: null, assigned_to_id: USERS['it-staff'] },
  group: { created_by_id: null, assigned_to_group_id: GROUP },
  role: { created_by_id: null, assigned_role: 'it-staff' },
  unowned: { created_by_id: null },
};
const build = (key, extra = {}) => {
  const task = M.Task.build({ id: 9, title: `T-${key}`, status: 'open', ...TASKS[key], ...extra }, { isNewRecord: false });
  task.destroy = async () => { task.destroyed = true; };
  return task;
};
let current;
const taskStub = (t) => stub(t, M.Task, { findByPk: async () => current, findAll: async () => [current], count: async () => 0 });

// task → [edit, delete] for it-staff (5), it2 (it-staff and group member), assessor
const EXPECT = {
  foreign: { 'it-staff': [false, false], it2: [false, false], owner: [false, false], dpo: [false, false], assessor: [true, true], admin: [true, true] },
  created: { 'it-staff': [true, true], it2: [false, false], assessor: [true, true] },
  assigned: { 'it-staff': [true, false], it2: [false, false], owner: [false, false] },
  group: { 'it-staff': [false, false], it2: [true, false], owner: [false, false] },
  role: { 'it-staff': [true, false], it2: [true, false], dpo: [false, false] },
  unowned: { 'it-staff': [false, false], dpo: [false, false], assessor: [true, true] },
};

for (const [key, byUser] of Object.entries(EXPECT)) {
  test(`task "${key}": view, edit, delete by REST and MCP`, async (t) => {
    taskStub(t);
    stub(t, M.Asset, { findAll: async () => [] });
    for (const [who, [edit, del]] of Object.entries(byUser)) {
      const label = `${key}/${who}`;
      const code = (ok) => (ok ? 200 : 403);

      current = build(key);
      assert.equal((await rest(who, 'GET', '/api/tasks/9')).status, code(edit), `GET ${label}`);
      const [row] = (await rest(who, 'GET', '/api/tasks?all=true')).json;
      assert.deepEqual([row.can_edit, row.can_delete], [edit, del], `flags ${label}`);

      // Taking the task over in the same request must not help.
      const put = await rest(who, 'PUT', '/api/tasks/9', { status: 'done', assigned_to_id: USERS[who], assigned_role: 'it-staff', created_by_id: USERS[who] });
      assert.equal(put.status, code(edit), `PUT ${label}`);
      assert.equal(current.status, edit ? 'done' : 'open', `status ${label}`);
      assert.equal(current.created_by_id ?? null, TASKS[key].created_by_id ?? null, `creator ${label}`);

      current = build(key);
      assert.equal((await rest(who, 'DELETE', '/api/tasks/9')).status, code(del), `DELETE ${label}`);
      assert.equal(!!current.destroyed, del, `destroyed ${label}`);

      current = build(key);
      assert.equal((await tool(who, 'isms_get_task', { id: 9 })).error, !edit, `mcp get ${label}`);
      assert.equal((await tool(who, 'isms_update_task', { id: 9, assigned_to_id: USERS[who] })).error, !edit, `mcp update ${label}`);
      current = build(key);
      assert.equal((await tool(who, 'isms_complete_task', { id: 9 })).error, !edit, `mcp complete ${label}`);
      assert.equal(current.status, edit ? 'done' : 'open', `mcp status ${label}`);
      current = build(key);
      assert.equal((await tool(who, 'isms_delete_task', { id: 9 })).error, !del, `mcp delete ${label}`);
      assert.equal(!!current.destroyed, del, `mcp destroyed ${label}`);
    }
  });
}

test('the permission matrix still applies: a responsible viewer cannot edit', async (t) => {
  taskStub(t);
  current = build('unowned', { assigned_to_id: USERS.viewer });
  const res = await rest('viewer', 'GET', '/api/tasks/9');
  assert.equal(res.status, 200);
  assert.deepEqual([res.json.can_edit, res.json.can_delete], [false, false]);
  assert.equal((await rest('viewer', 'PUT', '/api/tasks/9', { status: 'done' })).status, 403);
});

test('MCP_SECRET (no id) matches neither tasks without creator nor without assignee', async (t) => {
  taskStub(t);
  current = build('unowned');
  assert.equal((await tool('secret', 'isms_complete_task', { id: 9 })).error, true);
  current = build('role');
  assert.equal((await tool('secret', 'isms_complete_task', { id: 9 })).error, false);
});

test('acknowledging a reminder closes its task only for those who may edit it', async (t) => {
  taskStub(t);
  stub(t, M.Reminder, { findByPk: async () => M.Reminder.build({ id: 3, asset_id: 1, task_id: 9, status: 'pending' }, { isNewRecord: false }) });
  for (const [key, closed] of [['foreign', false], ['assigned', true]]) {
    current = build(key);
    const res = await rest('it-staff', 'PATCH', '/api/reminders/3/acknowledge');
    assert.equal(res.status, 200);
    assert.equal(res.json.status, 'acknowledged');
    assert.equal(res.json.task_closed, closed, key);
    assert.equal(current.status, closed ? 'done' : 'open', key);
    current = build(key);
    assert.equal(JSON.parse((await tool('it-staff', 'isms_acknowledge_reminder', { id: 3 })).text).task_closed, closed, `mcp ${key}`);
    assert.equal(current.status, closed ? 'done' : 'open', `mcp ${key}`);
  }
});

test('a treatment measure does not close a foreign task linked by its id', async (t) => {
  taskStub(t);
  const { updateItem } = src('services', 'riskTreatmentService');
  const risk = M.Risk.build({ id: 4, title: 'R', owner_id: USERS['it-staff'] }, { isNewRecord: false });
  const item = () => M.RiskTreatmentItem.build({ id: 2, risk_id: 4, title: 'M', option: 'mitigate', status: 'planned', task_id: 9 }, { isNewRecord: false });
  stub(t, M.RiskTreatmentItem, { findByPk: async () => item(), findAll: async () => [] });
  stub(t, M.Task, { findByPk: async () => current, count: async () => 1 });
  const user = await access.attachAccess({ id: USERS['it-staff'], name: 'it' });
  const run = async (key, extra) => {
    current = build(key, extra);
    await updateItem(risk, item(), { status: 'implemented' }, user, { user, ip: null });
    return current.status;
  };
  assert.equal(await run('foreign'), 'open');
  assert.equal(await run('foreign', { related_type: 'risk', related_id: 4 }), 'done');
  assert.equal(await run('assigned'), 'done');
});

// ─── Documents of pentests, audits and AI systems ────────────────────────────

const KINDS = {
  pentest: { url: '/api/pentests', field: 'pentest_id', model: M.PentestProject, category: 'pentest_report', module: 'pentest' },
  audit: { url: '/api/compliance/audits', field: 'audit_id', model: M.Audit, category: 'audit_report' },
  ai_system: { url: '/api/ai-act', field: 'ai_system_id', model: M.AiSystem, category: 'ai_documentation', module: 'ai_act' },
};
let fileNo = 0;
const document = (values) => {
  const file = `doc-${++fileNo}.txt`;
  fs.writeFileSync(path.join(UPLOADS, file), 'content');
  const none = Object.fromEntries(M.Document.PARENT_FIELDS.map((f) => [f, null]));
  const doc = M.Document.build({ id: 50, filename: file, original_name: 'report.txt', category: 'other', size: 7, uploaded_by: 1, ...none, ...values }, { isNewRecord: false });
  doc.destroy = async () => { doc.destroyed = true; };
  return doc;
};
const upload = (category) => {
  const form = new FormData();
  form.append('file', new Blob(['content']), 'report.txt');
  if (category) form.append('category', category);
  return form;
};

test('every parent column is covered by a visibility rule', () => {
  const { PARENTS } = src('routes', 'documents');
  assert.deepEqual(PARENTS.map((p) => p.field), M.Document.PARENT_FIELDS);
  const fks = Object.values(M.Document.associations).filter((a) => a.associationType === 'BelongsTo' && a.foreignKey !== 'uploaded_by').map((a) => a.foreignKey);
  assert.deepEqual(fks.sort(), [...M.Document.PARENT_FIELDS].sort());
});

for (const [kind, k] of Object.entries(KINDS)) {
  test(`${kind} documents: list, upload, download, delete`, async (t) => {
    let doc;
    let where;
    let created;
    stub(t, k.model, { findByPk: async (id) => (Number(id) === 1 || Number(id) === 2 ? { id: Number(id) } : null) });
    stub(t, M.Document, {
      findAll: async (q) => { where = q.where; return []; },
      create: async (v) => { created = v; doc = M.Document.build({ ...v, id: 50 }, { isNewRecord: false }); return doc; },
      findByPk: async (id) => (Number(id) === 50 ? doc : null),
    });

    assert.equal((await rest('viewer', 'GET', `${k.url}/1/documents`)).status, 200);
    assert.equal(where[k.field], 1);
    assert.equal(where.category[Op.ne], 'contract');
    await rest('assessor', 'GET', `${k.url}/1/documents`);
    assert.equal(where.category, undefined);
    assert.equal((await rest('admin', 'GET', `${k.url}/9/documents`)).status, 404);
    assert.equal((await rest('admin', 'GET', `${k.url}/x/documents`)).status, 400);

    const up = await rest('it-staff', 'POST', `${k.url}/1/documents`, upload(k.category));
    assert.equal(up.status, 201, up.text);
    assert.equal(created[k.field], 1);
    assert.equal(created.category, k.category);
    assert.equal(audit.at(-1).entity_id, 1);
    assert.equal((await rest('viewer', 'POST', `${k.url}/1/documents`, upload())).status, 403);
    const files = fs.readdirSync(UPLOADS).length;
    created = null;
    assert.equal((await rest('admin', 'POST', `${k.url}/1/documents`, upload('nonsense'))).status, 400);
    assert.equal(created, null);
    await new Promise((r) => { setTimeout(r, 50); });
    assert.equal(fs.readdirSync(UPLOADS).length, files, 'a refused upload leaves no file');

    doc = document({ [k.field]: 1 });
    assert.equal((await rest('viewer', 'GET', `${k.url}/1/documents/50/download`)).text, 'content');
    assert.equal((await rest('admin', 'GET', `${k.url}/2/documents/50/download`)).status, 403, 'other record');
    assert.equal((await rest('admin', 'DELETE', `${k.url}/2/documents/50`)).status, 403, 'other record');
    assert.equal((await rest('admin', 'GET', `${k.url}/1/documents/51/download`)).status, 404);
    assert.equal((await rest('admin', 'GET', `${k.url}/1/documents/abc/download`)).status, 404);
    assert.equal((await rest('viewer', 'DELETE', `${k.url}/1/documents/50`)).status, 403);
    for (const other of Object.values(KINDS).filter((o) => o !== k)) {
      stub(t, other.model, { findByPk: async () => ({ id: 1 }) });
      assert.equal((await rest('admin', 'GET', `${other.url}/1/documents/50/download`)).status, 403, 'same id, other kind');
    }

    doc = document({ [k.field]: 1, category: 'contract' });
    for (const who of ['viewer', 'it-staff']) assert.equal((await rest(who, 'GET', `${k.url}/1/documents/50/download`)).status, 403, `contract ${who}`);
    assert.equal((await rest('it-staff', 'DELETE', `${k.url}/1/documents/50`)).status, 403);
    assert.equal((await rest('dpo', 'GET', `${k.url}/1/documents/50/download`)).status, 200);

    doc = document({ [k.field]: 1 });
    assert.equal((await rest('it-staff', 'DELETE', `${k.url}/1/documents/50`)).status, 200);
    assert.equal(doc.destroyed, true);
    assert.equal(fs.existsSync(path.join(UPLOADS, doc.filename)), false);

    // The same through MCP.
    assert.equal((await tool('viewer', 'isms_list_documents', { entity_type: kind, entity_id: 1 })).error, false);
    assert.equal(where[k.field], 1);
    assert.equal(where.category[Op.ne], 'contract');
  });

  test(`${kind} documents: no view of the record, no document`, async (t) => {
    let doc = document({ [k.field]: 1 });
    stub(t, k.model, { findByPk: async () => ({ id: 1 }) });
    stub(t, M.Document, { findByPk: async () => doc, findAll: async () => [] });
    stub(t, M.DocumentAnalysisRun, { findAll: async () => [] });
    const { canAccessDocumentParent } = src('routes', 'documents');
    const as = async (who) => ({ user: await access.attachAccess({ id: USERS[who] }) });

    assert.equal((await rest('dpo', 'GET', '/api/documents/50/analyze')).status, 200);
    assert.equal(await canAccessDocumentParent(await as('dpo'), doc), true);

    // The role loses the view permission for the register.
    const perm = { pentest: 'pentests', audit: 'compliance_audits', ai_system: 'ai_act' }[kind];
    GRANTS[USERS.dpo] = [{ custom_role_id: 1, base_role: 'dpo', permissions: { [perm]: { view: false } } }];
    try {
      assert.equal((await rest('dpo', 'GET', `${k.url}/1/documents`)).status, 403);
      assert.equal((await rest('dpo', 'GET', `${k.url}/1/documents/50/download`)).status, 403);
      assert.equal((await rest('dpo', 'GET', '/api/documents/50/analyze')).status, 403);
      assert.equal((await tool('dpo', 'isms_list_documents', { entity_type: kind, entity_id: 1 })).error, true);
      assert.equal(await canAccessDocumentParent(await as('dpo'), doc), false);
      // Loaded without the column: must not count as "belongs to nothing".
      assert.equal(await canAccessDocumentParent(await as('dpo'), M.Document.build({ id: 50, asset_id: null }, { isNewRecord: false, raw: true })), false);
      assert.equal(await canAccessDocumentParent(await as('dpo'), { id: 50 }), false);
    } finally { GRANTS[USERS.dpo] = [{ system_role: 'dpo' }]; }

    if (k.module) {
      setModule(k.module, false);
      try {
        assert.equal((await rest('admin', 'GET', `${k.url}/1/documents`)).status, 403);
        assert.equal((await rest('admin', 'GET', '/api/documents/50/analyze')).status, 403);
        assert.equal((await tool('admin', 'isms_delete_document', { doc_id: 50 })).error, true);
        assert.equal(doc.destroyed, undefined);
      } finally { setModule(k.module, true); }
    }

    // The record is gone, the document stays: administrators and assessors only.
    doc = document({ category: k.category });
    assert.equal((await rest('dpo', 'GET', '/api/documents/50/analyze')).status, 403);
    assert.equal((await rest('assessor', 'GET', '/api/documents/50/analyze')).status, 200);
  });
}

test('queries that feed the visibility check load every parent column', () => {
  const code = fs.readFileSync(path.join(BACKEND, 'src', 'services', 'bsiCheckService.js'), 'utf8');
  assert.equal((code.match(/\.\.\.Document\.PARENT_FIELDS/g) || []).length, 4);
  assert.doesNotMatch(code, /'asset_id', 'vendor_id'/);
});
