# OpenISMS v3.10.5 — dependency security update

Patch release. No database migrations, no configuration changes, no change in behaviour.

## Security

| Package | From | To | Where |
|---|---|---|---|
| `hono` (indirect, through `@modelcontextprotocol/sdk`) | 4.13.23 | 4.13.28 | backend, lockfile only (#384) |

The update contains the upstream fixes for:

| Advisory | Affected part of `hono` |
|---|---|
| GHSA-mw99-gmf7-9h45 | response body of a `HEAD` request is not cancelled |
| GHSA-fp85-3h2p-83r3 | `validator()`, quadratic time on a crafted `Content-Type` |
| GHSA-c3fr-c59r-vjqg | `renderToReadableStream()` in `hono/jsx/dom/server` |
| GHSA-4g8q-x826-x59j | `TrieRouter`, constrained parameter with a trailing slash |
| GHSA-wc4m-2pcm-27j4 | `LinearRouter`, constrained parameter |
| GHSA-35wx-x9pq-979x | `app.mount()` with a trailing `/*` |
| GHSA-w7f3-43qv-6mx9 | `TrieRouter`, empty segment at a wildcard (`except()`) |
| GHSA-j3r2-rrfw-mq2r | `validator()`, `Content-Type` with more than one media type |
| GHSA-fchq-xxfc-3c5m | AWS Lambda adapters, `Host` header |

**Does this affect OpenISMS?** We found no use of the affected parts. OpenISMS serves HTTP with Express
and does not import `hono` itself. The MCP SDK uses `@hono/node-server` for its HTTP transport; loading
the SDK modules that OpenISMS uses brings in a single `hono` file, the WebSocket helper (`hono/ws`).
The routers, `validator()`, `app.mount()`, the JSX renderer and the Lambda adapters are not loaded.
We ship the update so that installations do not carry a version with known vulnerabilities.

## CI

- Dependabot auto-merge runs on `pull_request` instead of `pull_request_target` (#385). No effect on
  installations.

## Upgrading

Nothing to do beyond the usual update. Docker: pull `ghcr.io/grcforge/openisms-app:v3.10.5`. Bare metal:
install the release package or let your updater pick up `v3.10.5`. `GET /api/version` reports `3.10.5`
afterwards.
