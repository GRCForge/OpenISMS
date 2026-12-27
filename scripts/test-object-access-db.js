#!/usr/bin/env node
'use strict';

/**
 * Integration test against a THROWAWAY Postgres database for v3.12.0:
 *
 *   1. Schema upgrade: a documents table as in v3.11.1 (no pentest_id and
 *      ai_system_id, old category enum) gets the new columns, foreign keys and
 *      enum values from sequelize.sync({ alter: { drop: false } }), the way
 *      index.js runs it; rows are kept and a second run changes nothing.
 *   2. Password resets delete the API tokens of that user only; the token stops
 *      working, a failed transaction keeps both password and tokens.
 *   3. Tasks: rules with real groups and roles; automated tasks without creator.
 *   4. Documents of pentests, audits and AI systems over HTTP; deleting the
 *      record keeps the document without a reference.
 *
 * Runs only with OBJECT_ACCESS_TEST_DB=1 and DB_* / DATABASE_URL pointing at an
 * empty test database — schema public is dropped:
 *
 *   OBJECT_ACCESS_TEST_DB=1 DATABASE_URL=postgres://u:p@localhost/openisms_test \
 *   JWT_SECRET=x ENCRYPTION_KEY=y node scripts/test-object-access-db.js
 */

if (process.env.OBJECT_ACCESS_TEST_DB !== '1') {
  console.log('Skipped (set OBJECT_ACCESS_TEST_DB=1 and DB_* for a throwaway database).');
  process.exit(0);
}

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const BACKEND = path.join(__dirname, '..', 'backend');
const src = (...p) => require(path.join(BACKEND, 'src', ...p));
const dep = (name) => require(require.resolve(name, { paths: [BACKEND] }));

const UPLOADS = fs.mkdtempSync(path.join(os.tmpdir(), 'isms-access-db-'));
process.env.UPLOAD_DIR = UPLOADS;

let failures = 0;
const eq = (label, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${label}${ok ? '' : ` → ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`}`);
};

(async () => {
  const sequelize = src('config', 'database');
  await sequelize.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  const m = src('models');
  const sql = async (q, replacements) => (await sequelize.query(q, { replacements }))[0];
  const sync = () => m.sequelize.sync({ alter: { drop: false } });
  await m.sequelize.sync();

  // ── 1. Upgrade ────────────────────────────────────────────────────────────
  console.log('Schema upgrade from v3.11.1:');
  await sql(`
    ALTER TABLE documents DROP COLUMN pentest_id, DROP COLUMN ai_system_id, ALTER COLUMN category DROP DEFAULT;
    ALTER TYPE enum_documents_category RENAME TO old_category;
    CREATE TYPE enum_documents_category AS ENUM ('contract','dpa','policy','certificate','risk_report','risk_acceptance','other');
    ALTER TABLE documents ALTER COLUMN category TYPE enum_documents_category USING category::text::enum_documents_category,
      ALTER COLUMN category SET DEFAULT 'other';
    DROP TYPE old_category;`);
  const { User, Group, GroupMember, GroupRole, ApiToken, Task, Document } = m;
  const hash = await User.hashPassword('Old-Passw0rd!');
  const u = {};
  for (const role of ['admin', 'assessor', 'owner', 'it-staff', 'dpo', 'viewer']) {
    u[role] = await User.create({ name: role, email: `${role}@test.invalid`, password_hash: hash, role });
    const g = await Group.create({ name: `G-${role}` });
    await GroupRole.create({ group_id: g.id, system_role: role });
    await GroupMember.create({ group_id: g.id, user_id: u[role].id });
  }
  const asset = await m.Asset.create({ name: 'A', type: 'hardware', classification: 'internal', owner_id: u.owner.id, assessor_id: u.assessor.id });
  await sql(`INSERT INTO documents (asset_id, uploaded_by, filename, original_name, category, created_at) VALUES (${asset.id}, ${u.admin.id}, 'old.txt', 'old.txt', 'dpa', now())`);

  const describe = async () => ({
    columns: (await sql("SELECT column_name FROM information_schema.columns WHERE table_name = 'documents' AND column_name IN ('pentest_id','audit_id','ai_system_id') AND is_nullable = 'YES' ORDER BY 1")).map((r) => r.column_name),
    foreignKeys: (await sql(`SELECT a.attname, c.confdeltype FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
      WHERE c.conrelid = 'documents'::regclass AND c.contype = 'f' AND a.attname IN ('pentest_id','audit_id','ai_system_id') ORDER BY 1`)).map((r) => `${r.attname}:${r.confdeltype}`),
    categories: (await sql('SELECT unnest(enum_range(NULL::enum_documents_category))::text AS v')).map((r) => r.v).sort(),
    rows: await sql('SELECT asset_id, category::text, pentest_id, audit_id, ai_system_id FROM documents'),
  });
  await sync();
  const first = await describe();
  eq('columns', first.columns, ['ai_system_id', 'audit_id', 'pentest_id']);
  eq('foreign keys with ON DELETE SET NULL (n)', first.foreignKeys, ['ai_system_id:n', 'audit_id:n', 'pentest_id:n']);
  eq('categories', first.categories, [...Document.getAttributes().category.values].sort());
  eq('existing document unchanged', first.rows, [{ asset_id: asset.id, category: 'dpa', pentest_id: null, audit_id: null, ai_system_id: null }]);
  await sync();
  eq('second start changes nothing', await describe(), first);

  // ── App ───────────────────────────────────────────────────────────────────
  await m.Setting.upsert({ key: 'modules', value: { pentest: true, ai_act: true } });
  const express = dep('express');
  const jwt = dep('jsonwebtoken');
  const { requireModule } = src('middleware', 'modules');
  const app = express();
  app.use(express.json());
  app.use('/api/auth', src('routes', 'auth'));
  app.use('/api/users', src('routes', 'users'));
  app.use('/api/tasks', src('routes', 'tasks'));
  app.use('/api/pentests/:pentestId/documents', requireModule('pentest'), src('routes', 'documents'));
  app.use('/api/pentests', requireModule('pentest'), src('routes', 'pentests'));
  app.use('/api/compliance/audits/:auditId/documents', src('routes', 'documents'));
  app.use('/api/compliance', src('routes', 'compliance'));
  app.use('/api/ai-act/:aiSystemId/documents', requireModule('ai_act'), src('routes', 'documents'));
  app.use('/api/ai-act', requireModule('ai_act'), src('routes', 'ai-act'));
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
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
  const as = (who) => jwt.sign({ id: u[who].id }, process.env.JWT_SECRET);

  // ── 2. API tokens ─────────────────────────────────────────────────────────
  console.log('\nPassword and API tokens:');
  const { hashToken } = src('services', 'cryptoService');
  const newToken = async (user, expires_at = null) => {
    const value = `isms_api_${crypto.randomBytes(32).toString('hex')}`;
    await ApiToken.create({ user_id: user.id, name: 'T', token_hash: hashToken(value), token_prefix: value.slice(0, 17), expires_at });
    return value;
  };
  const count = (user) => ApiToken.count({ where: { user_id: user.id } });
  const mine = await newToken(u.owner);
  await newToken(u.owner, new Date(Date.now() - 1000));
  const other = await newToken(u.dpo);
  eq('token works', (await call(mine, 'GET', '/api/auth/me')).status, 200);
  const changed = await call(as('owner'), 'POST', '/api/auth/change-password', { current_password: 'Old-Passw0rd!', new_password: 'New-Passw0rd-1!' });
  eq('own change: one token still valid (the other has expired)', [changed.status, changed.json.active_api_tokens === 1, await count(u.owner)], [200, true, 2]);
  const reset = await call(as('admin'), 'PUT', `/api/users/${u.owner.id}`, { password: 'New-Passw0rd-2!' });
  eq('administrator reset: both revoked', [reset.status, reset.json.api_tokens_revoked === 2, await count(u.owner)], [200, true, 0]);
  eq('revoked token is refused', (await call(mine, 'GET', '/api/auth/me')).status, 401);
  eq('tokens of others stay', (await call(other, 'GET', '/api/auth/me')).status, 200);

  const link = 'reset-link';
  await u.dpo.update({ reset_password_token: crypto.createHash('sha256').update(link).digest('hex'), reset_password_expires: new Date(Date.now() + 60000) });
  eq('reset link', (await call(null, 'POST', '/api/auth/reset-password', { token: link, new_password: 'New-Passw0rd-3!' })).status, 200);
  eq('reset link: token revoked', [await count(u.dpo), (await call(other, 'GET', '/api/auth/me')).status], [0, 401]);
  const logged = await sql("SELECT action, details->>'api_tokens_revoked' AS n FROM audit_logs WHERE details ? 'api_tokens_revoked' ORDER BY id");
  eq('audit log names the number', logged, [{ action: 'change_password', n: '2' }, { action: 'update', n: '1' }]);

  await newToken(u.viewer);
  await sql("CREATE FUNCTION no_delete() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'blocked'; END $$ LANGUAGE plpgsql; CREATE TRIGGER no_delete BEFORE DELETE ON api_tokens FOR EACH ROW EXECUTE FUNCTION no_delete()");
  const failed = await call(as('admin'), 'PUT', `/api/users/${u.viewer.id}`, { password: 'New-Passw0rd-4!' });
  await sql('DROP TRIGGER no_delete ON api_tokens');
  await u.viewer.reload();
  eq('tokens cannot be deleted → password unchanged', [failed.status >= 400, await u.viewer.validatePassword('Old-Passw0rd!')], [true, true]);

  // ── 3. Tasks ──────────────────────────────────────────────────────────────
  console.log('\nTasks:');
  const team = await Group.create({ name: 'Team' });
  await GroupMember.create({ group_id: team.id, user_id: u['it-staff'].id });
  src('services', 'accessService').invalidateAccessCache();
  const put = async (who, values) => {
    const task = await Task.create({ title: 'T', ...values });
    const res = await call(as(who), 'PUT', `/api/tasks/${task.id}`, { status: 'done', assigned_to_id: u[who].id });
    await task.reload();
    return [res.status, task.status];
  };
  eq('automated task by role', await put('dpo', { assigned_role: 'dpo' }), [200, 'done']);
  eq('automated task by group', await put('it-staff', { assigned_to_group_id: team.id }), [200, 'done']);
  eq('automated task by person', await put('owner', { assigned_to_id: u.owner.id }), [200, 'done']);
  eq('foreign task, taken over in the request', await put('owner', { assigned_to_group_id: team.id }), [403, 'open']);
  const own = (await call(as('owner'), 'POST', '/api/tasks', { title: 'Own', assigned_to_id: u.dpo.id })).json;
  eq('creator: flags', [own.can_edit, own.can_delete], [true, true]);
  eq('assignee may not delete', (await call(as('dpo'), 'DELETE', `/api/tasks/${own.id}`)).status, 403);
  const list = (await call(as('dpo'), 'GET', '/api/tasks?all=true')).json.find((x) => x.id === own.id);
  eq('assignee: flags', [list.can_edit, list.can_delete], [true, false]);
  eq('creator deletes', (await call(as('owner'), 'DELETE', `/api/tasks/${own.id}`)).status, 200);

  // ── 4. Documents ──────────────────────────────────────────────────────────
  console.log('\nDocuments:');
  const kinds = [
    ['pentest_id', '/api/pentests', { title: 'P' }, 'pentest_report'],
    ['audit_id', '/api/compliance/audits', { title: 'A' }, 'audit_report'],
    ['ai_system_id', '/api/ai-act', { name: 'AI' }, 'ai_documentation'],
  ];
  for (const [field, url, values, category] of kinds) {
    const record = (await call(as('admin'), 'POST', url, values)).json;
    const form = new FormData();
    form.append('file', new Blob(['content']), 'report.txt');
    form.append('category', category);
    const doc = (await call(as('assessor'), 'POST', `${url}/${record.id}/documents`, form)).json;
    eq(`${field}: stored`, [doc?.[field], doc?.category, doc?.uploader?.name], [record.id, category, 'assessor']);
    eq(`${field}: listed`, (await call(as('viewer'), 'GET', `${url}/${record.id}/documents`)).json.map((d) => d.id), [doc.id]);
    eq(`${field}: download`, (await call(as('viewer'), 'GET', `${url}/${record.id}/documents/${doc.id}/download`)).text, 'content');
    eq(`${field}: record deleted`, (await call(as('admin'), 'DELETE', `${url}/${record.id}`)).status, 200);
    const left = await Document.findByPk(doc.id);
    eq(`${field}: document kept without reference`, [left[field], fs.existsSync(path.join(UPLOADS, left.filename))], [null, true]);
    const { canAccessDocumentParent } = src('routes', 'documents');
    const { attachAccess } = src('services', 'accessService');
    const may = async (who) => canAccessDocumentParent({ user: await attachAccess(await User.findByPk(u[who].id)) }, left);
    eq(`${field}: then for assessors, not for viewers`, [await may('assessor'), await may('viewer')], [true, false]);
    eq(`${field}: old path`, (await call(as('admin'), 'GET', `${url}/${record.id}/documents`)).status, 404);
  }

  server.close();
  server.closeAllConnections();
  await sequelize.close();
  fs.rmSync(UPLOADS, { recursive: true, force: true });
  console.log(failures ? `\n${failures} check(s) failed.` : '\nAll checks passed.');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
