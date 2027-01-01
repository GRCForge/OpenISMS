#!/usr/bin/env node
'use strict';

/**
 * Backup export, preview and restore over HTTP, through the real route module:
 * the ZIP written by archiver has to be readable by adm-zip, and every row and
 * file has to come back unchanged. Database, login and audit log are replaced,
 * no DB needed.
 *
 * Also covers a small archive whose only entry name has tens of thousands of
 * path segments (CVE-2026-162149, adm-zip < 0.6.2): reading it blocked the
 * event loop and took memory quadratic to the depth of the name.
 *
 * Run: node scripts/test-backup-roundtrip.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const zlib = require('zlib');

const BACKEND = path.join(__dirname, '..', 'backend');
const SRC = path.join(BACKEND, 'src');
const fromBackend = (name) => require(require.resolve(name, { paths: [BACKEND] }));

const uploads = fs.mkdtempSync(path.join(os.tmpdir(), 'isms-roundtrip-'));
process.env.UPLOAD_DIR = uploads;

const stub = (rel, exports) => {
  const file = require.resolve(path.join(SRC, rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
};

const tables = {
  assets: Array.from({ length: 1201 }, (_, i) => ({ id: i + 1, name: `Gerät ${i + 1} – "ä/ö"`, payload: { a: i } })),
  empty_table: [],
};
const columns = {
  assets: { id: 'integer', name: 'text', payload: 'jsonb' },
  empty_table: { id: 'integer' },
};
const inserted = {};

const sequelize = {
  transaction: async (fn) => fn({}),
  query: async (sql, { replacements } = {}) => {
    const tbl = (sql.match(/(?:FROM|INTO) "([^"]+)"/) || [])[1];
    if (sql.startsWith('SELECT COUNT')) return [[{ cnt: tables[tbl].length }]];
    if (sql.startsWith('SELECT')) {
      const after = replacements ? replacements[0] : 0;
      const limit = Number((sql.match(/LIMIT (\d+)/) || [])[1] || Infinity);
      return [tables[tbl].filter((r) => r.id > after).slice(0, limit)];
    }
    if (sql.startsWith('DELETE')) inserted[tbl] = [];
    if (sql.startsWith('INSERT')) {
      const names = Object.keys(columns[tbl]);
      for (let i = 0; i < replacements.length; i += names.length) {
        inserted[tbl].push(Object.fromEntries(names.map((n, k) => [n, replacements[i + k]])));
      }
    }
    return [[]];
  },
};
const noRows = { findAll: async () => [] };
const pass = (req, res, next) => next();

stub('middleware/rateLimiter', { heavyLimiter: pass });
stub('middleware/auth', { authenticate: pass, requirePermission: () => pass });
stub('models', { sequelize, Document: noRows, Template: noRows, Policy: noRows, PolicyVersion: noRows });
stub('services/auditService', { auditFromReq: async () => {} });
stub('services/graphService', { rebuild: async () => ({}), istVerfuegbar: () => false });
stub('utils/pgSchema', {
  quote: (n) => `"${n}"`,
  tabellen: async () => Object.keys(tables),
  primaerschluessel: async () => 'id',
  spalten: async (_, tbl) => columns[tbl],
  sequenzenAusgleichen: async () => {},
});

let failures = 0;
const check = (label, cond, detail) => {
  if (!cond) failures++;
  console.log(`  ${cond ? 'ok  ' : 'FAIL'}  ${label}${cond || detail === undefined ? '' : ` → ${detail}`}`);
};

/** A ZIP with one empty, stored entry of the given name. */
function zipWithName(name) {
  const n = Buffer.from(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt32LE(zlib.crc32(''), 14);
  local.writeUInt16LE(n.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt32LE(zlib.crc32(''), 16);
  central.writeUInt16LE(n.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + n.length, 12);
  end.writeUInt32LE(local.length + n.length, 16);
  return Buffer.concat([local, n, central, n, end]);
}

(async () => {
  const app = fromBackend('express')();
  app.use('/', require(path.join(SRC, 'routes/backup')));
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (route, buf) => {
    const form = new FormData();
    form.append('backup', new Blob([buf]), 'backup.zip');
    const res = await fetch(base + route, { method: 'POST', body: form });
    return { status: res.status, body: await res.json() };
  };

  try {
    const files = {
      'report.pdf': Buffer.from(Array.from({ length: 70000 }, (_, i) => (i * 31) % 256)),
      'policies/Richtlinie Zugriff – Übersicht.txt': Buffer.from('Größe & Maß'),
      'policies/empty.txt': Buffer.alloc(0),
    };
    for (const [rel, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(uploads, rel)), { recursive: true });
      fs.writeFileSync(path.join(uploads, rel), content);
    }

    console.log('Export:');
    const exported = await fetch(`${base}/export`);
    const zip = Buffer.from(await exported.arrayBuffer());
    check('responds with a ZIP', exported.status === 200 && zip.readUInt32LE(0) === 0x04034b50, exported.status);

    console.log('Preview:');
    const preview = await post('/preview', zip);
    check('reads the metadata', preview.status === 200 && preview.body.tables?.assets === 1201, JSON.stringify(preview));
    check('lists all files', preview.body.files?.count === 3, JSON.stringify(preview.body.files));

    console.log('Restore:');
    for (const rel of Object.keys(files)) fs.rmSync(path.join(uploads, rel));
    const restore = await post('/restore', zip);
    check('succeeds', restore.status === 200 && restore.body.success === true, JSON.stringify(restore));
    check('restores 3 files, rejects none', restore.body.files_restored === 3 && restore.body.files_rejected === 0);
    const rows = (inserted.assets || []).map((r) => ({ ...r, payload: JSON.parse(r.payload) }));
    check('all rows are unchanged', JSON.stringify(rows) === JSON.stringify(tables.assets), rows.length);
    for (const [rel, content] of Object.entries(files)) {
      const target = path.join(uploads, rel);
      check(`file is unchanged: ${rel}`, fs.existsSync(target) && fs.readFileSync(target).equals(content));
    }

    console.log('Invalid archives:');
    check('no ZIP → 400', (await post('/preview', Buffer.from('not a zip'))).status === 400);
    const deep = zipWithName(`${'a/'.repeat(20000)}f`);
    const started = process.hrtime.bigint();
    const nested = await post('/preview', deep);
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    check('deeply nested name → 400', nested.status === 400, nested.status);
    // A few milliseconds when fixed, seconds when every parent folder is created.
    check(`deeply nested name is read without delay (${Math.round(ms)} ms)`, ms < 1000);
  } finally {
    server.closeAllConnections();
    server.close();
    fs.rmSync(uploads, { recursive: true, force: true });
  }

  console.log(failures ? `\n${failures} check(s) failed.` : '\nAll checks passed.');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
