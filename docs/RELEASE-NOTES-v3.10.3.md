# OpenISMS v3.10.3 — maintenance release

Patch release. No database migrations, no configuration changes, no change in behaviour.

## Runtime and dependencies

| Package | From | To | Where |
|---|---|---|---|
| `node` (Docker base image, both stages, pinned by digest) | 26.14.0-alpine | 26.15.1-alpine | Docker image (#374) |
| `helmet` | 8.3.0 | 9.0.0 | backend (#373) |
| `@anthropic-ai/sdk` | 1.17.0 | 1.20.0 | backend (#371) |
| `@simplewebauthn/server` | 14.1.0 | 14.2.0 | backend (#371) |
| `express-rate-limit` | 8.7.5 | 8.7.6 | backend (#371) |
| `jose` | 6.2.19 | 6.3.1 | backend (#371) |
| `mammoth` | 1.13.0 | 1.13.1 | backend (#371) |
| `nodemailer` | 10.6.3 | 10.6.6 | backend (#371) |
| `openai` | 7.69.0 | 7.73.0 | backend (#371) |
| `read-excel-file` | 9.3.20 | 9.3.26 | backend (#371) |
| `i18next` | 27.2.11 | 27.2.12 | frontend (#370) |
| `i18next-http-backend` | 4.1.2 | 4.1.3 | frontend (#370) |
| `lucide-react` | 1.87.0 | 1.90.0 | frontend (#370) |
| `react-router` | 8.5.3 | 8.5.4 | frontend (#370) |
| `write-excel-file` | 4.1.1 | 4.1.13 | frontend (#370) |
| `postcss` (build only) | 8.5.34 | 8.5.35 | frontend (#370) |
| `vite` (build only) | 8.4.1 | 8.4.2 | frontend (#370) |

Node.js 26.15.1 is the current LTS (Lithium) and includes the 26.15.0 security release of 7 December 2026.

### helmet 9

helmet 9 requires Node 22+, accepts only strings, arrays or `Set`s as CSP directive values, rejects an
empty `Referrer-Policy` and limits the HSTS `max-age` to about 100 years. OpenISMS' configuration uses
none of the removed forms: the response headers are identical to v3.10.2 (checked with HSTS on and off
and with and without `upgrade-insecure-requests`). An `HSTS_MAX_AGE` above roughly 100 years now stops
the backend at startup instead of being passed through.

### minimatch

`write-excel-file` 4.1.13 brings in `archiver-node` 8, which depends on `minimatch` 10. A frontend
`overrides` entry lifts it to `^11.0.8`, which fixes GHSA-c859-jr93-m5j4 (CVE-2026-140006) and
GHSA-g3hv-75wg-m249 (CVE-2026-118764) (#370).

## Supply chain and CI

- `github/codeql-action` (init, autobuild, analyze) 4.39.5 → 4.39.6, still pinned to commit SHAs (#372).
- Node.js 26.15.1 in GitHub workflows, GitLab CI and the OSS scanner image (`node:26.15.1-bookworm`,
  now pinned by digest) (#374).
- Dependabot now also watches the base image in `.oss-scanner/Dockerfile` (#374).

## Upgrading

Nothing to do beyond the usual update. Docker: pull `ghcr.io/grcforge/openisms-app:v3.10.3`. Bare metal: install the release package or let your updater pick up `v3.10.3`. `GET /api/version` reports `3.10.3` afterwards.
