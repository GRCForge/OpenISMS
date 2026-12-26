#!/usr/bin/env node
'use strict';

/**
 * Regression tests for the security review 2026-12.
 *
 * The real routes and the real MCP server run in an Express app; the models are
 * the real ones, only their finders and writers are replaced. No database, no
 * network.
 *
 *  - record visibility of the MCP tools (assets, incidents, contracts, search)
 *  - MCP_SECRET is not a person: no API tokens, sign-offs or acknowledgements
 *  - no secrets in the user payload of the MCP user tools
 *  - a password change ends older sessions on /mcp as well
 *  - linked incidents (risk, asset, vendor) follow the incident scope
 *  - dashboard activity without details, notifications need reminders.view
 *  - contract policies cannot be downloaded by viewers and IT staff
 *  - credentials of administrative accounts need admin.roles
 *  - user import works, MCP audit entries are signed, e-mails escape names
 *  - the values the MCP tools offer exist in the database enums
 *  - follow-up after v3.11.0: secrets on API token requests, linked incidents and
 *    contracts in advisories, graph and controls, deleted incidents in figures,
 *    restore of JSON text values, address matching, APP_URL lists
 *
 * Run: node scripts/test-security-review-2026-12.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const BACKEND = path.join(__dirname, '..', 'backend');
const src = (...p) => require(path.join(BACKEND, 'src', ...p));
const dep = (name) => require(require.resolve(name, { paths: [BACKEND] }));

const UPLOADS = fs.mkdtempSync(path.join(os.tmpdir(), 'isms-review-'));
const MCP_KEY = 'review-key-for-tests-only-'.padEnd(40, 'x');
Object.assign(process.env, {
  JWT_SECRET: process.env.JWT_SECRET || 'review-secret-for-tests-only',
  ENCRYPTION_KEY: process.env.ENCRYPTION_KEY || 'review-encryption-key-for-tests',
  UPLOAD_DIR: UPLOADS, APP_URL: 'https://isms.example.test',
  MCP_SECRET: MCP_KEY, MCP_SECRET_ROLE: 'admin',
});

// Every role comes from groups; the test users carry theirs directly. Patched
// before anything else loads, because the other modules take the function by value.
const access = src('services', 'accessService');
const realAttach = access.attachAccess;
const GRANTS = {};
access.attachAccess = async (user) => {
  if (!user || user.technical) return realAttach(user);
  const grants = GRANTS[user.id] || [];
  for (const [k, value] of Object.entries({ accessGrants: grants, roles: access.rolesOfGrants(grants), groupIds: [] })) {
    Object.defineProperty(user, k, { value, enumerable: false, configurable: true, writable: true });
  }
  return user;
};

const M = src('models');
const { Op } = dep('sequelize');
const jwt = dep('jsonwebtoken');
const express = dep('express');

// Whatever a test does not provide does not exist.
M.sequelize.query = async () => [];
M.sequelize.transaction = async (a, b) => (b || a)({ LOCK: {} });

const USERS = { admin: 1, assessor: 2, owner: 3, viewer: 4, 'it-staff': 5, employee: 6, dpo: 7, none: 8, delegate: 9 };
const users = {};
for (const [name, id] of Object.entries(USERS)) {
  users[id] = M.User.build({ id, name, email: `${name}@example.test`, role: 'none', active: true, last_seen_at: new Date(), password_hash: 'HASH-VALUE' }, { isNewRecord: false });
  if (access.isBuiltinRole(name)) GRANTS[id] = [{ system_role: name }];
}
GRANTS[USERS.delegate] = [{ base_role: 'viewer', permissions: { users: { view: true, edit: true } } }];
M.User.findByPk = async (id) => users[id] || null;
const { Model } = dep('sequelize');
Model.prototype.save = async function save() { return this; };
Model.prototype.update = async function update(values) { this.set(values); return this; };
Model.prototype.reload = async function reload() { return this; };
const auditRows = [];
M.AuditLog.create = async (values) => { const row = M.AuditLog.build({ id: auditRows.length + 1, created_at: new Date(), ...values }); auditRows.push(row); return row; };

const asset = (id, name, extra = {}) => M.Asset.build({ id, name, type: 'server', status: 'active', ...extra }, { isNewRecord: false, include: [{ model: M.Incident, as: 'incidents' }, { model: M.Policy, as: 'policies' }] });
const INCIDENTS = {
  gdpr: { id: 1, title: 'GDPR-ONLY', is_gdpr_incident: true, is_security_incident: false, deleted: false, data_breach_details: 'BREACH-DETAILS' },
  security: { id: 2, title: 'SECURITY-ONLY', is_gdpr_incident: false, is_security_incident: true, deleted: false },
  removed: { id: 3, title: 'REMOVED', is_gdpr_incident: true, is_security_incident: true, deleted: true },
};
const incident = (k) => M.Incident.build({ ...INCIDENTS[k] }, { isNewRecord: false });

let server;
let base;
before(async () => {
  const app = express();
  app.use(express.json());
  for (const r of ['assets', 'vendors', 'risks', 'dashboard', 'notifications', 'policies', 'users', 'import', 'compliance', 'auth', 'controls', 'graph', 'me', 'report', 'review']) {
    app.use(`/api/${r}`, src('routes', r));
  }
  app.use('/api/threat-intel', src('routes', 'threatIntel'));
  app.use('/mcp', src('mcp', 'server').createMcpRouter());
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.close();
  server.closeAllConnections();
  fs.rmSync(UPLOADS, { recursive: true, force: true });
});

const session = (who, options = {}) => jwt.sign({ id: USERS[who], ...options.claims }, process.env.JWT_SECRET);
const rest = async (who, method, url, body) => {
  const form = body instanceof FormData;
  const res = await fetch(base + url, {
    method, body: form || !body ? body : JSON.stringify(body),
    headers: { authorization: `Bearer ${session(who)}`, ...(body && !form ? { 'content-type': 'application/json' } : {}) },
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, text, json };
};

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
const connect = async (token) => {
  const { sessionId } = await rpc(token, INIT);
  await rpc(token, { method: 'notifications/initialized' }, sessionId);
  return (message) => rpc(token, { id: 2, ...message }, sessionId);
};
const tool = async (who, name, args = {}) => {
  const send = await connect(who === 'secret' ? MCP_KEY : session(who));
  const { data } = await send({ method: 'tools/call', params: { name, arguments: args } });
  assert.ok(data?.result, `${name}: ${JSON.stringify(data?.error)}`);
  return { error: !!data.result.isError, text: data.result.content[0].text };
};
// Replace model methods for one test.
const stub = (t, model, methods) => { for (const [k, fn] of Object.entries(methods)) t.mock.method(model, k, fn); };
const text = (where) => JSON.stringify(where, (_, v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Reflect.ownKeys(v).map((k) => [String(k), v[k]])) : v));

// ─── MCP: record visibility ──────────────────────────────────────────────────

test('MCP asset tools only reach assets the role may see', async (t) => {
  let where;
  stub(t, M.Asset, {
    findByPk: async () => asset(10, 'FOREIGN', { owner_id: USERS.admin }),
    findAll: async (q) => { where = q.where; return []; },
  });
  for (const name of ['isms_get_asset', 'isms_get_asset_cve_report']) {
    const denied = await tool('employee', name, { id: 10 });
    assert.equal(denied.error, true, name);
    assert.ok(!denied.text.includes('FOREIGN'), name);
  }
  assert.equal((await tool('admin', 'isms_get_asset', { id: 10 })).error, false);
  assert.equal((await tool('owner', 'isms_update_asset', { id: 10, description: 'x' })).error, true);

  await tool('employee', 'isms_list_assets');
  assert.deepEqual(where[Op.or], [{ owner_id: USERS.employee }, { assessor_id: USERS.employee }]);
  await tool('admin', 'isms_list_assets');
  assert.equal(where[Op.or], undefined);
});

test('MCP incident tools follow the incident scope and hide deleted incidents', async (t) => {
  let where;
  let current = 'gdpr';
  stub(t, M.Incident, {
    findAll: async (q) => { where = q.where; return []; },
    findByPk: async () => incident(current),
  });
  await tool('viewer', 'isms_list_incidents');
  assert.equal(where.deleted, false);
  assert.equal(where.is_security_incident, true);
  await tool('dpo', 'isms_list_incidents');
  assert.equal(where.is_gdpr_incident, true);

  assert.equal((await tool('it-staff', 'isms_update_incident_status', { id: 1, status: 'closed' })).error, true);
  assert.equal((await tool('it-staff', 'isms_update_incident', { id: 1, impact: 'x' })).error, true);
  current = 'removed';
  assert.equal((await tool('admin', 'isms_update_incident_status', { id: 3, status: 'closed' })).error, true);
});

test('isms_search applies the visibility of each register', async (t) => {
  const seen = {};
  for (const name of ['Asset', 'Risk', 'Incident', 'Task']) stub(t, M[name], { findAll: async (q) => { seen[name] = q.where; return []; } });
  await tool('employee', 'isms_search', { query: 'x' });
  assert.deepEqual(seen.Asset?.[Op.or], [{ owner_id: USERS.employee }, { assessor_id: USERS.employee }]);
  assert.equal(seen.Incident?.is_security_incident, true);
});

test('MCP hides contracts from viewers and IT staff', async (t) => {
  let where;
  stub(t, M.Policy, {
    findByPk: async () => M.Policy.build({ id: 5, title: 'CONTRACT', category: 'contract' }, { isNewRecord: false }),
    findAll: async (q) => { where = q.where; return []; },
  });
  assert.equal((await tool('viewer', 'isms_get_policy', { id: 5 })).error, true);
  assert.equal((await tool('assessor', 'isms_get_policy', { id: 5 })).error, false);
  await tool('viewer', 'isms_list_policies');
  assert.equal(where.category[Op.ne], 'contract');
});

test('isms_delete_incident keeps the record', async (t) => {
  const item = incident('security');
  let destroyed = false;
  item.destroy = async () => { destroyed = true; };
  stub(t, M.Incident, { findByPk: async () => item });
  stub(t, M.Task, { update: async () => [0] });
  assert.equal((await tool('admin', 'isms_delete_incident', { id: 2, deletion_reason: 'duplicate' })).error, false);
  assert.equal(destroyed, false);
  assert.equal(item.deleted, true);
  assert.equal(item.deletion_reason, 'duplicate');
});

// ─── MCP: identity ───────────────────────────────────────────────────────────

test('MCP_SECRET cannot act as a person', async (t) => {
  const created = [];
  const create = async (v) => { created.push(v); return { id: 1, ...v }; };
  stub(t, M.ApiToken, { create, findByPk: async () => ({ id: 1, user_id: 1, name: 'x', destroy: async () => created.push('destroy') }) });
  stub(t, M.ReviewSignOff, { create });
  stub(t, M.PolicyAcknowledgment, { create });
  stub(t, M.Policy, { findByPk: async () => M.Policy.build({ id: 5, title: 'P', category: 'policy' }, { isNewRecord: false }) });
  for (const [name, args] of [
    ['isms_create_api_token', { name: 't' }], ['isms_revoke_api_token', { id: 1 }],
    ['isms_create_review_signoff', {}], ['isms_acknowledge_policy', { id: 5 }],
  ]) assert.equal((await tool('secret', name, args)).error, true, name);
  assert.deepEqual(created, []);
});

test('MCP user tools return no secrets', async () => {
  const target = users[USERS.viewer];
  target.set({ totp_secret: 'TOTP-VALUE', reset_password_token: 'RESET-VALUE' });
  const res = await tool('admin', 'isms_update_user', { id: USERS.viewer, department: 'D' });
  target.set({ totp_secret: null, reset_password_token: null });
  assert.equal(res.error, false, res.text);
  assert.doesNotMatch(res.text, /password_hash|totp_secret|reset_password_token|HASH-VALUE|TOTP-VALUE|RESET-VALUE/);
});

test('a password change ends older sessions on /mcp', async () => {
  const now = Math.floor(Date.now() / 1000);
  const old = session('employee', { claims: { iat: now - 600 } });
  assert.equal((await rpc(old, INIT)).status, 200);
  users[USERS.employee].password_changed_at = new Date((now - 60) * 1000);
  try {
    assert.equal((await rpc(old, INIT)).status, 401);
    assert.equal((await rpc(session('employee'), INIT)).status, 200);
  } finally { users[USERS.employee].password_changed_at = null; }
});

test('MCP audit entries carry a valid integrity signature', async (t) => {
  stub(t, M.Task, { create: async (v) => M.Task.build({ id: 4, ...v }) });
  auditRows.length = 0;
  assert.equal((await tool('admin', 'isms_create_task', { title: 'T' })).error, false);
  assert.equal(auditRows.length, 1);
  assert.equal(auditRows[0].actor_id, USERS.admin);
  assert.equal(src('services', 'auditService').verifyAuditRow(auditRows[0]), true);
});

// ─── REST: linked records ────────────────────────────────────────────────────

const LINKED = Object.values(INCIDENTS);
test('linked incidents follow the incident scope', async (t) => {
  stub(t, M.Asset, { findByPk: async () => asset(10, 'A', { incidents: LINKED, policies: [{ id: 5, title: 'CONTRACT', category: 'contract' }] }) });
  const own = await rest('it-staff', 'GET', '/api/assets/10');
  assert.equal(own.status, 200);
  assert.deepEqual(own.json.incidents.map((i) => i.title), ['SECURITY-ONLY']);
  assert.deepEqual(own.json.policies, []);
  const all = await rest('admin', 'GET', '/api/assets/10');
  assert.deepEqual(all.json.incidents.map((i) => i.title), ['GDPR-ONLY', 'SECURITY-ONLY']);
  assert.equal(all.json.policies.length, 1);

  let query;
  stub(t, M.Vendor, { findByPk: async (_, q) => { query = q; return M.Vendor.build({ id: 1, name: 'V', incidents: LINKED }, { include: [{ model: M.Incident, as: 'incidents' }] }); } });
  const vendor = await rest('it-staff', 'GET', '/api/vendors/1');
  assert.deepEqual(vendor.json.incidents.map((i) => i.title), ['SECURITY-ONLY']);
  assert.ok(!query.include.find((i) => i.as === 'incidents').attributes.includes('data_breach_details'));

  const { LINKED_INCIDENT_ATTRIBUTES, visibleIncidents } = src('services', 'incidentVisibility');
  assert.ok(!LINKED_INCIDENT_ATTRIBUTES.includes('data_breach_details'));
  assert.deepEqual(visibleIncidents({ roles: ['dpo'] }, LINKED).map((i) => i.id), [1]);
});

test('the risk list does not load incident details', async (t) => {
  let query;
  stub(t, M.Risk, { findAll: async (q) => { query ||= q; return []; } });
  await rest('viewer', 'GET', '/api/risks');
  const link = query.include.find((i) => i.as === 'incidents');
  assert.ok(link.attributes && !link.attributes.includes('data_breach_details'));
  assert.ok(link.attributes.includes('is_gdpr_incident'), 'needed for the scope check');
});

test('dashboard activity carries no audit details', async (t) => {
  let query;
  for (const n of ['Asset', 'Assessment', 'Reminder']) stub(t, M[n], { findAll: async () => [], count: async () => 0 });
  stub(t, M.AuditLog, { findAll: async (q) => { query = q; return []; } });
  assert.equal((await rest('employee', 'GET', '/api/dashboard')).status, 200);
  assert.ok(query.attributes);
  for (const field of ['details', 'ip_address']) assert.ok(!query.attributes.includes(field), field);
  assert.ok(query.where.entity_type[Op.notIn].includes('incident'));
  await rest('admin', 'GET', '/api/dashboard');
  assert.ok(!query.where.entity_type[Op.notIn].includes('incident'));
});

test('notifications name assets only with reminders.view', async (t) => {
  stub(t, M.Reminder, { findAll: async () => [], update: async () => [0] });
  stub(t, M.Notification, { findAll: async () => [] });
  stub(t, M.Asset, { findAll: async () => [asset(10, 'FOREIGN')] });
  const none = await rest('none', 'GET', '/api/notifications');
  assert.equal(none.status, 200);
  assert.ok(!none.text.includes('FOREIGN'));
  assert.ok((await rest('viewer', 'GET', '/api/notifications')).text.includes('FOREIGN'));
});

test('employees see only their own training participation', async (t) => {
  const row = { id: 1, title: 'T', assignments: [{ user_id: USERS.employee }, { user_id: USERS.admin }] };
  const model = [M.Training, M.TrainingCourse].find(Boolean);
  stub(t, model, { findAll: async () => [row] });
  const res = await rest('employee', 'GET', '/api/compliance/trainings-list');
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.json[0].assignments.map((a) => a.user_id), [USERS.employee]);
  assert.equal((await rest('admin', 'GET', '/api/compliance/trainings-list')).json[0].assignments.length, 2);
});

test('contract policies are not downloadable by viewers and IT staff', async (t) => {
  fs.mkdirSync(path.join(UPLOADS, 'policies'), { recursive: true });
  const row = (category) => M.Policy.build({ id: 5, title: 'P', category, file_url: 'missing.pdf' }, { isNewRecord: false });
  let category = 'contract';
  stub(t, M.Policy, { findByPk: async () => row(category) });
  stub(t, M.PolicyVersion, { findOne: async () => M.PolicyVersion.build({ id: 7, policy_id: 5, file_url: 'missing.pdf' }) });
  for (const url of ['/api/policies/5/download', '/api/policies/5/versions/7/download']) {
    for (const who of ['viewer', 'it-staff']) assert.equal((await rest(who, 'GET', url)).status, 403, `${who} ${url}`);
    // Allowed to read, the file itself does not exist here.
    assert.equal((await rest('assessor', 'GET', url)).status, 404, url);
  }
  category = 'policy';
  assert.equal((await rest('viewer', 'GET', '/api/policies/5/download')).status, 404);
});

// ─── Accounts ────────────────────────────────────────────────────────────────

test('credentials of an administrative account need admin.roles', async () => {
  const { mayChangeCredentials } = src('services', 'permissionService');
  const who = (name) => access.attachAccess(users[USERS[name]]);
  assert.equal(await mayChangeCredentials(await who('delegate'), await who('admin')), false);
  assert.equal(await mayChangeCredentials(await who('delegate'), await who('viewer')), true);
  assert.equal(await mayChangeCredentials(await who('admin'), await who('admin')), true);
  assert.equal(await mayChangeCredentials(await who('delegate'), await who('delegate')), true);

  const changes = { password: 'Another-Passw0rd!1' };
  assert.equal((await rest('delegate', 'PUT', `/api/users/${USERS.admin}`, changes)).status, 403);
  assert.equal((await rest('delegate', 'PUT', `/api/users/${USERS.admin}`, { email: 'other@example.test' })).status, 403);
  assert.equal(users[USERS.admin].email, 'admin@example.test');
});

test('user import creates accounts with an unknown password', async (t) => {
  let created;
  stub(t, M.User, { create: async (v) => { const u = M.User.build({ ...v }); await u.validate(); created = u; return u; } });
  // The role column (default viewer) becomes a group membership.
  t.mock.method(access, 'groupForSystemRole', async () => ({ id: 1 }));
  t.mock.method(access, 'syncUserRoles', async () => 0);
  stub(t, M.GroupMember, { findOrCreate: async () => [{}, true] });
  const form = new FormData();
  form.set('type', 'user');
  form.set('mapping', JSON.stringify({ name: 'name', email: 'email' }));
  form.set('file', new Blob(['name;email\nNew Person;new@example.test\n'], { type: 'text/csv' }), 'users.csv');
  const res = await rest('admin', 'POST', '/api/import/process', form);
  assert.equal(res.json?.created, 1, res.text);
  assert.match(created.password_hash, /^\$2/);
});

test('reminder e-mails escape names', async (t) => {
  const mail = src('services', 'emailService');
  const sent = [];
  t.mock.method(mail, 'sendEmail', async (m) => { sent.push(m); });
  delete require.cache[require.resolve(path.join(BACKEND, 'src', 'services', 'reminderService'))];
  const jobs = {};
  t.mock.method(dep('node-cron'), 'schedule', (at, job) => { jobs[at] = job; });
  src('services', 'reminderService').startReminderService();
  const owner = { id: 3, name: '<b>owner</b>', email: 'owner@example.test' };
  stub(t, M.Reminder, {
    findAll: async () => [{ id: 1, title: 'R', due_date: '2026-01-01', status: 'pending', Asset: { id: 1, name: '<img src=x>', owner }, asset: { id: 1, name: '<img src=x>', owner }, update: async () => {}, save: async () => {} }],
    update: async () => [1],
  });
  await jobs['0 0 * * *']();
  assert.ok(sent.length);
  for (const m of sent) assert.doesNotMatch(m.html, /<img|<b>/);
});

// ─── Follow-up after v3.11.0 ─────────────────────────────────────────────────

test('GET /auth/me returns no secrets, also for an API token', async (t) => {
  const row = { id: USERS.viewer, name: 'viewer', email: 'viewer@example.test', active: true, password_hash: 'HASH-VALUE', totp_secret: 'TOTP-SECRET', reset_password_token: 'RESET-HASH', reset_password_expires: new Date() };
  stub(t, M.User, {
    findByPk: async (id, { attributes } = {}) => M.User.build(
      Object.fromEntries(Object.entries(row).filter(([k]) => !attributes?.exclude?.includes(k))), { isNewRecord: false }),
  });
  stub(t, M.ApiToken, { findOne: async () => ({ user_id: USERS.viewer, expires_at: null }) });
  for (const token of [`isms_api_${'0'.repeat(64)}`, session('viewer')]) {
    const res = await fetch(`${base}/api/auth/me`, { headers: { authorization: `Bearer ${token}` } });
    const body = await res.text();
    assert.equal(res.status, 200);
    assert.doesNotMatch(body, /TOTP-SECRET|RESET-HASH|HASH-VALUE|totp_secret|reset_password/);
  }
});

test('threat advisories show a linked incident only within its scope', async (t) => {
  let linked = 'gdpr';
  const advisory = () => M.ThreatAdvisory.build({ id: 1, title: 'A', incident: { ...INCIDENTS[linked] } }, { isNewRecord: false, include: [{ model: M.Incident, as: 'incident' }] });
  stub(t, M.ThreatAdvisory, { findAndCountAll: async () => ({ rows: [advisory()], count: 1 }), findByPk: async () => advisory() });
  const shown = async (who) => [
    (await rest(who, 'GET', '/api/threat-intel/advisories')).json.items[0].incident,
    (await rest(who, 'GET', '/api/threat-intel/advisories/1')).json.incident,
  ].map((i) => i?.title ?? null);
  assert.deepEqual(await shown('it-staff'), [null, null]);
  assert.deepEqual(await shown('dpo'), ['GDPR-ONLY', 'GDPR-ONLY']);
  linked = 'removed';
  assert.deepEqual(await shown('admin'), [null, null]);
});

test('graph results hide incidents and contracts the user may not see', async (t) => {
  const graph = src('services', 'graphService');
  const node = (label, pk, title) => ({ label, properties: { pk, title } });
  const nodes = [node('Asset', 9, 'ASSET'), node('Incident', 1, 'GDPR-ONLY'), node('Incident', 2, 'SECURITY-ONLY'), node('Policy', 5, 'CONTRACT')];
  t.mock.method(graph, 'istVerfuegbar', () => true);
  t.mock.method(graph, 'cypher', async (_q, _p, columns) => (columns[0] === 'ziel'
    ? nodes.map((ziel) => ({ ziel, distanz: 1 }))
    : [{ knoten: nodes, kanten: [], laenge: 3 }]));
  stub(t, M.Incident, { findAll: async ({ where }) => Object.values(INCIDENTS).filter((i) => where.id.includes(i.id) && !i.deleted
    && (!where.is_security_incident || i.is_security_incident) && (!where.is_gdpr_incident || i.is_gdpr_incident)) });
  stub(t, M.Policy, { findAll: async () => [] });

  const viewer = await rest('viewer', 'GET', '/api/graph/impact/asset/10');
  assert.deepEqual(viewer.json.items.map((i) => i.properties.title), ['ASSET', 'SECURITY-ONLY']);
  assert.equal(viewer.json.total, 2);
  const path5 = await rest('viewer', 'GET', '/api/graph/path/asset/9/asset/10');
  assert.equal(path5.json.nodes.length, 4);
  assert.doesNotMatch(path5.text, /GDPR-ONLY|CONTRACT/);
  assert.equal((await rest('viewer', 'GET', '/api/graph/impact/incident/1')).status, 404);
  assert.equal((await rest('viewer', 'GET', '/api/graph/path/incident/1/asset/9')).status, 404);
  assert.equal((await rest('admin', 'GET', '/api/graph/impact/asset/10')).json.total, 4);
});

test('saving a control keeps the contracts the user does not see', async (t) => {
  let saved;
  const control = { id: 1, code: 'C', title: 'T', status: 'planned', framework: 'custom', update: async () => {}, getPolicies: async () => [{ id: 5 }], setPolicies: async (ids) => { saved = ids; } };
  stub(t, M.Control, { findByPk: async () => control });
  await rest('it-staff', 'PUT', '/api/controls/1', { policy_ids: [7] });
  assert.deepEqual(saved, [7, 5]);
  await rest('admin', 'PUT', '/api/controls/1', { policy_ids: [7] });
  assert.deepEqual(saved, [7]);
});

test('figures and automation leave out deleted incidents', async (t) => {
  const wheres = [];
  for (const m of Object.values(M)) {
    if (typeof m?.findAll === 'function' && m !== M.User) stub(t, m, { findAll: async () => [], count: async () => 0 });
  }
  stub(t, M.Incident, { findAll: async (q) => { wheres.push(q?.where); return []; }, count: async (q) => { wheres.push(q?.where); return 0; } });
  const sso = { id: 20, name: 'sso', sso_user: true, totp_enabled: false, created_at: new Date(0) };
  stub(t, M.User, { findAll: async (q) => (q?.where?.active === false ? [] : [sso]) });
  const tasks = [];
  stub(t, M.Task, { findOne: async () => null, create: async (v) => { tasks.push(v); return v; } });

  for (const url of ['/api/review/kpis', '/api/report/trends', '/api/me/overview']) assert.equal((await rest('admin', 'GET', url)).status, 200, url);
  assert.equal((await tool('admin', 'isms_get_dashboard')).error, false);
  await src('services', 'taskAutomationService').runTaskAutomation();
  const counted = wheres.filter((w) => !(text(w).includes('contained') && text(w).includes('closed') && !w.updated_at && w.deleted === undefined));
  assert.ok(counted.length >= 10, `${counted.length} queries`);
  for (const w of counted) assert.equal(w?.deleted, false, text(w));
  // SSO accounts cannot set up MFA here, so they get no task for it.
  assert.deepEqual(tasks, []);
});

test('MCP_SECRET can report an incident, owners can list vendors', async (t) => {
  let created;
  stub(t, M.Incident, { create: async (v) => { created = v; return { id: 1, ...v }; } });
  assert.equal((await tool('secret', 'isms_create_incident', { title: 'x', category: 'other', severity: 'low' })).error, false);
  assert.equal(created.reporter_id, null); // the pseudo id 0 violates the foreign key
  let attributes;
  stub(t, M.Vendor, { findAll: async (q) => { attributes = q.attributes; return []; } });
  await tool('owner', 'isms_list_vendors');
  assert.deepEqual(attributes.filter((a) => !M.Vendor.rawAttributes[a]), []);
});

test('isms_get_my_overview hides contracts and needs policies.view', async (t) => {
  let where = null;
  for (const m of ['GroupMember', 'Asset', 'Task', 'Notification', 'UserTraining', 'PolicyAcknowledgment']) stub(t, M[m], { findAll: async () => [] });
  stub(t, M.Policy, { findAll: async (q) => { where = q.where; return []; } });
  await tool('none', 'isms_get_my_overview');
  assert.equal(where, null);
  await tool('viewer', 'isms_get_my_overview');
  assert.equal(where.category?.[Op.ne], 'contract');
  await tool('assessor', 'isms_get_my_overview');
  assert.equal(where.category, undefined);
});

test('a contested training creates a task on the course', async (t) => {
  let task;
  stub(t, M.UserTraining, { findByPk: async () => M.UserTraining.build({ id: 77, user_id: USERS.employee, training_id: 4, training_title: 'T' }, { isNewRecord: false }) });
  stub(t, M.Task, { create: async (v) => { task = v; return v; } });
  assert.equal((await rest('employee', 'POST', '/api/compliance/trainings/77/contest', { comment: 'not me' })).status, 200);
  assert.deepEqual([task.related_type, task.related_id], ['training', 4]);
});

test('restore turns text in a JSON column into valid JSON', () => {
  const normalize = src('routes', 'backup')._normalizeValue;
  for (const value of ['', 'plain text', 'a "quoted" one']) assert.equal(JSON.parse(normalize('jsonb', value)), value);
  assert.equal(normalize('jsonb', '{"a":1}'), '{"a":1}');
  assert.equal(normalize('jsonb', ['x']), '["x"]');
  assert.equal(normalize('jsonb', null), null);
});

test('a scanned address matches as a whole', () => {
  const re = new RegExp(src('utils', 'sqlUtils').ipPattern('10.0.0.1'));
  for (const name of ['10.0.0.1', 'Linux (10.0.0.1)', '10.0.0.1:443']) assert.match(name, re);
  for (const name of ['10.0.0.15', '110.0.0.1', '10.0.0.100', '10a0b0c1']) assert.doesNotMatch(name, re);
  const v6 = new RegExp(src('utils', 'sqlUtils').ipPattern('fe80::1'));
  assert.match('Linux (fe80::1)', v6);
  for (const name of ['fe80::1a', 'fe80::12', 'Server 801', 'Printer']) assert.doesNotMatch(name, v6);
});

test('APP_URL may be a list; links use its first entry', (t) => {
  const before = process.env.APP_URL;
  t.after(() => { process.env.APP_URL = before; });
  process.env.APP_URL = 'https://a.example.test/, https://b.example.test';
  assert.equal(src('utils', 'appUrl').appUrl(), 'https://a.example.test');
  assert.equal(src('services', 'oidcService').getCallbackUrl(), 'https://a.example.test/api/auth/oidc/callback');
});

test('only tokens of Microsoft Entra ID go to Microsoft Graph', () => {
  const { isMicrosoftIssuer } = src('services', 'oidcIdentity');
  for (const iss of ['https://login.microsoftonline.com/tenant/v2.0', 'https://sts.windows.net/tenant/', 'https://acme.ciamlogin.com/tenant/v2.0']) assert.equal(isMicrosoftIssuer(iss), true, iss);
  for (const iss of ['https://sso.example.test/realms/a', 'https://login.microsoftonline.com.example.test/', 'https://example.test/?login.microsoftonline.com', undefined]) assert.equal(isMicrosoftIssuer(iss), false, String(iss));
  assert.match(fs.readFileSync(path.join(BACKEND, 'src', 'routes', 'authOidc.js'), 'utf8'), /isMicrosoftIssuer\(config\.serverMetadata\(\)\.issuer\)/);
});

// ─── MCP: contract with the database ─────────────────────────────────────────

test('values offered by the MCP tools exist in the database', async () => {
  const send = await connect(session('admin'));
  const { data } = await send({ method: 'tools/list' });
  const tools = Object.fromEntries(data.result.tools.map((x) => [x.name, x.inputSchema.properties || {}]));
  // tool → [model, { parameter: column }], for parameters named like a column
  const contract = {};
  for (const [name, properties] of Object.entries(tools)) {
    const m = /^isms_(create|update)_(.+)$/.exec(name);
    if (!m) continue;
    const model = MODEL_OF[m[2]];
    if (!model) continue;
    contract[name] = [model, Object.fromEntries(Object.keys(properties).filter((p) => M[model].rawAttributes[p]).map((p) => [p, p]))];
  }
  let compared = 0;
  for (const [name, [model, columns]] of Object.entries(contract)) {
    for (const [param, column] of Object.entries(columns)) {
      const offered = tools[name][param]?.enum;
      const allowed = M[model].rawAttributes[column].type.values;
      if (!offered || !allowed) continue;
      compared++;
      assert.deepEqual(offered.filter((v) => !allowed.includes(v)), [], `${name}.${param}`);
    }
  }
  assert.ok(compared >= 25, `only ${compared} parameters compared`);
});

const MODEL_OF = {
  pentest: 'PentestProject', pentest_finding: 'PentestFinding', asset: 'Asset', assessment: 'Assessment', risk: 'Risk', incident: 'Incident', task: 'Task', vendor: 'Vendor',
  control: 'Control', policy: 'Policy', legal_requirement: 'LegalRequirement', dataflow: 'DataFlow',
  vvt_entry: 'VvtEntry', vvt_dsfa: 'Dsfa', user_training: 'UserTraining', ai_system: 'AiSystem',
  subject_request: 'SubjectRequest', subject_request_status: 'SubjectRequest', incident_status: 'Incident', control_status: 'Control', bcm_process: 'BcmProcess', bcm_exercise: 'BcmExercise',
  dora_third_party: 'DoraThirdParty', dora_test: 'DoraResilienceTest',
  kpi: 'Kpi', audit: 'Audit', audit_finding: 'AuditFinding', tisax_assessment: 'TisaxAssessment', tisax_requirement: 'TisaxRequirement',
};
