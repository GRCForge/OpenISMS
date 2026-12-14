# OpenISMS v3.10.2 — maintenance release

Patch release. No database migrations, no configuration changes, no change in behaviour.

## Runtime and dependencies

| Package | From | To | Where |
|---|---|---|---|
| `node` (Docker base image, both stages, pinned by digest) | 26.13.1-alpine | 26.14.0-alpine | Docker image (#368) |
| `@anthropic-ai/sdk` | 1.14.0 | 1.17.0 | backend (#365) |
| `docx` | 9.16.1 | 9.16.2 | backend (#365) |
| `jose` | 6.2.18 | 6.2.19 | backend (#365) |
| `nodemailer` | 10.6.1 | 10.6.3 | backend (#365) |
| `openai` | 7.65.0 | 7.69.0 | backend (#365) |
| `pdfmake` | 0.3.15 | 0.3.16 | backend (#365) |
| `axios` | 1.21.1 | 1.22.0 | frontend (#367) |
| `i18next` | 27.2.10 | 27.2.11 | frontend (#367) |
| `lucide-react` | 1.82.0 | 1.87.0 | frontend (#367) |
| `mermaid` | 12.4.0 | 12.4.1 | frontend (#367) |
| `recharts` | 3.11.2 | 3.11.3 | frontend (#367) |
| `@vitejs/plugin-react` (build only) | 6.3.0 | 6.3.1 | frontend (#367) |
| `autoprefixer` (build only) | 10.7.0 | 10.7.1 | frontend (#367) |
| `vite` (build only) | 8.4.0 | 8.4.1 | frontend (#367) |

## Supply chain and CI

- `crowdin/github-action` 3.6.0 → 3.6.1 and `softprops/action-gh-release` 3.0.4 → 3.0.5, still pinned to commit SHAs (#366).

## Upgrading

Nothing to do beyond the usual update. Docker: pull `ghcr.io/grcforge/openisms-app:v3.10.2`. Bare metal: install the release package or let your updater pick up `v3.10.2`. `GET /api/version` reports `3.10.2` afterwards.
