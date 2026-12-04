# OpenISMS v3.10.1 — maintenance release

Patch release. No database migrations, no configuration changes, no change in behaviour.

## Runtime and dependencies

| Package | From | To | Where |
|---|---|---|---|
| `node` (Docker base image, both stages, pinned by digest) | 26.13.0-alpine | 26.13.1-alpine | Docker image (#362) |
| `cross-spawn` (backend lockfile) | 7.0.6 | 7.1.2 | backend (#361) |
| `i18next` | 27.2.9 | 27.2.10 | frontend (#357) |
| `mermaid` | 12.3.0 | 12.4.0 | frontend (#357) |
| `recharts` | 3.11.1 | 3.11.2 | frontend (#357) |
| `postcss` (build only) | 8.5.33 | 8.5.34 | frontend (#357) |

## Supply chain and CI

- Every GitHub Action is pinned to a full commit SHA with the release as comment; least-privilege permissions per job and `persist-credentials: false` on all checkouts (#361).
- New zizmor job in the Security & Quality workflow (SARIF to code scanning, fails on medium/high findings) (#361).
- Dependabot runs weekly with a seven-day cooldown and now also watches the Docker base image (#361).
- The wiki workflow skips publishing with a warning while the wiki repository does not exist, instead of failing on `main` (#363).

## Upgrading

Nothing to do beyond the usual update. Docker: pull `ghcr.io/grcforge/openisms-app:v3.10.1`. Bare metal: install the release package or let your updater pick up `v3.10.1`. `GET /api/version` reports `3.10.1` afterwards.
