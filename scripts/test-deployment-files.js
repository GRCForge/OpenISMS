#!/usr/bin/env node
'use strict';

/**
 * Deployment files: compose files, install.sh and the image cleanup of
 * release.yml. No Docker, no network, nothing is installed — the shell parts run
 * in a temporary directory with replaced gh, docker and npm commands.
 *
 *  - both compose files pass on what .env.example documents for the first start
 *    and for SSO
 *  - PostgreSQL 18 finds its data directory in the mounted volume
 *  - install.sh works from a Git checkout and from the release archive (prebuilt
 *    frontend, no scripts/), references existing files only and keeps .env private
 *  - the image cleanup keeps the platform images of every tagged image
 *  - the frontend links no API download directly (it needs the session header)
 *
 * Run: node scripts/test-deployment-files.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('node:child_process');
const { test, after } = require('node:test');
const assert = require('node:assert/strict');

const ROOT = path.join(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'isms-deploy-'));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const COMPOSE = ['docker-compose.yml', 'docker-compose.ghcr.single.yml'];
const install = read('install.sh');

const command = (dir, name, body) => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
};
const bash = (script, { bin, cwd = TMP, env = {} }) => execFileSync('bash', ['-e', '-c', script], {
  cwd, encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
});

test('compose files pass the initial password and the SSO settings on', () => {
  for (const file of COMPOSE) {
    const text = read(file);
    for (const name of ['ADMIN_PASSWORD', 'OIDC_ENABLED', 'OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET', 'OIDC_CLAIM_MAPPINGS']) {
      assert.match(text, new RegExp(`^ +${name}: \\$\\{${name}:-\\}$`, 'm'), `${file}: ${name}`);
    }
  }
});

test('docker-compose.yml keeps the PostgreSQL data in the mounted volume', () => {
  const text = read('docker-compose.yml');
  const [, mount] = /^ +- postgres_data:(\S+)$/m.exec(text);
  const [, pgdata] = /^ +PGDATA: (\S+)$/m.exec(text) || [];
  assert.equal(pgdata, mount);
});

test('install.sh references existing compose files', () => {
  for (const [, file] of install.matchAll(/-f (docker-compose[\w.]+)/g)) {
    assert.ok(fs.existsSync(path.join(ROOT, file)), file);
  }
});

// Helper functions of install.sh, without the interactive part.
const helpers = ['info', 'warn', 'error'].map((f) => `${f}() { :; }`).join('\n').replace('error() { :; }', 'error() { echo "$*" >&2; exit 1; }')
  + '\n' + ['copy_app_files', 'build_frontend', 'restrict_private_files']
  .map((f) => new RegExp(`^${f}\\(\\) \\{\\n[\\s\\S]*?\\n\\}$`, 'm').exec(install)[0]).join('\n');

const runInstall = (name, files) => {
  const source = path.join(TMP, name, 'source');
  const target = path.join(TMP, name, 'target');
  const bin = path.join(TMP, name, 'bin');
  fs.mkdirSync(target, { recursive: true });
  for (const f of files) {
    fs.mkdirSync(path.dirname(path.join(source, f)), { recursive: true });
    fs.writeFileSync(path.join(source, f), f);
  }
  fs.writeFileSync(path.join(target, '.env'), 'X=1', { mode: 0o644 });
  command(bin, 'npm', `echo "$*" >> "${target}/npm.log"`);
  bash(`${helpers}\ncopy_app_files\nbuild_frontend "$PWD"\nrestrict_private_files`, { bin, cwd: source, env: { INSTALL_DIR: target } });
  return target;
};

test('install.sh installs the release archive without building the frontend', () => {
  const target = runInstall('archive', ['backend/package.json', 'frontend/dist/index.html', 'VERSION']);
  assert.ok(fs.existsSync(path.join(target, 'frontend', 'dist', 'index.html')));
  assert.ok(!fs.existsSync(path.join(target, 'npm.log')));
  assert.equal(fs.statSync(path.join(target, '.env')).mode & 0o777, 0o600);
});

test('install.sh builds the frontend from a Git checkout', () => {
  const target = runInstall('checkout', ['backend/package.json', 'frontend/package.json', 'scripts/sync-version.js', 'VERSION']);
  assert.equal(fs.readFileSync(path.join(target, 'npm.log'), 'utf8'), 'ci\nrun build\n');
  assert.ok(fs.existsSync(path.join(target, 'scripts', 'sync-version.js')));
});

test('the nginx configuration sends every /api/ path to the backend', () => {
  assert.match(install, /^ {4}location \^~ \/api\/ \{$/m);
});

// ─── release.yml: image cleanup ──────────────────────────────────────────────

const cleanup = (() => {
  const lines = read('.github', 'workflows', 'release.yml').split('\n');
  const step = lines.findIndex((l) => l.includes('- name: Prune untagged and stale package versions'));
  const start = lines.findIndex((l, i) => i > step && l.trim() === 'run: |') + 1;
  const body = [];
  for (const l of lines.slice(start)) {
    if (l.trim() && !l.startsWith(' '.repeat(10))) break;
    body.push(l.slice(10));
  }
  return body.join('\n');
})();

const runCleanup = (name, inspectFails) => {
  const dir = path.join(TMP, name);
  const bin = path.join(dir, 'bin');
  const version = (id, digest, tags) => ({ id, name: digest, created_at: '2026-01-01', metadata: { container: { tags } } });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'versions.json'), JSON.stringify([
    version(1, 'sha256:index', ['latest', 'v1.0.0']), version(2, 'sha256:amd64', []), version(3, 'sha256:arm64', []), version(4, 'sha256:orphan', []),
  ]));
  fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({ manifests: [{ digest: 'sha256:amd64' }, { digest: 'sha256:arm64' }] }));
  command(bin, 'gh', `case "$*" in *DELETE*) echo "\${@: -1}" >> "${dir}/deleted" ;; *versions*) cat "${dir}/versions.json" ;; *) echo Organization ;; esac`);
  command(bin, 'docker', inspectFails ? 'exit 1' : `cat "${dir}/index.json"`);
  bash(cleanup, { bin, env: { OWNER: 'Example', PACKAGE: 'app', REGISTRY: 'registry.example.test' } });
  const file = path.join(dir, 'deleted');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => l.split('/').pop()) : [];
};

test('the image cleanup deletes only untagged versions no image refers to', () => {
  assert.deepEqual(runCleanup('cleanup', false), ['4']);
});

test('the image cleanup keeps untagged versions when an image cannot be read', () => {
  assert.deepEqual(runCleanup('cleanup-unreadable', true), []);
});

// ─── Frontend ────────────────────────────────────────────────────────────────

test('the frontend links no API download directly', () => {
  const found = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, e.name);
      if (e.isDirectory()) walk(file);
      else if (/\.tsx?$/.test(e.name) && /href=\{`(?:\/api|\$\{api\.defaults\.baseURL\})/.test(fs.readFileSync(file, 'utf8'))) found.push(file);
    }
  };
  walk(path.join(ROOT, 'frontend', 'src'));
  assert.deepEqual(found, []);
});
