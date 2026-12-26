# OpenISMS v3.11.1 — security release

**Upgrade promptly if you use personal API tokens, or give IT staff, viewers or other roles without
full incident access to threat intelligence or the relationship graph.** No database migrations.

The fixes come from a code audit of the backend, the MCP server, the frontend and the deployment files.

## Security

| Area | What changed |
|---|---|
| API tokens | `GET /api/auth/me` called with a personal API token no longer returns the TOTP secret and the password reset hash of the token's owner. Browser sessions were not affected. |
| Threat intelligence | An advisory shows its linked incident only to users who may see that incident. |
| Relationship graph | Impact and path queries no longer reveal the titles of incidents and contracts outside the caller's scope. |
| Single sign-on | The access token is sent to Microsoft Graph (profile photo) only if Microsoft issued it. Before, a login through another identity provider without a picture claim sent that provider's token to Microsoft. |
| MCP server | `isms_get_my_overview` lists contracts and policies only to users who may see them. |

If a personal API token may have been exposed, revoke it and reset the two-factor authentication of
its owner.

## Fixed

- Restoring a backup no longer stops with an error when a JSON field contains plain text.
- Docker full setup (`docker-compose.yml`): the PostgreSQL 18 container starts; it refused the data path.
- Saving a control as IT staff no longer removes linked contracts the user cannot see.
- Network scan: an address is compared as a whole, so `10.0.0.1` is no longer taken for `10.0.0.15`.
- Deleted incidents no longer count in the dashboard, the KPIs and the management report, and no longer
  create escalation tasks.
- SSO users no longer get a task to set up two-factor authentication, which they cannot do in OpenISMS.
- A training that was never completed no longer becomes "valid" overnight if it has an expiry date.
- The task for a contested training stays open; the nightly clean-up deleted it.
- MCP: `isms_list_vendors` works for all roles, and `isms_create_incident` works with `MCP_SECRET`.
- `APP_URL` with several addresses: reset links, SSO redirects and report links use the first one.
- A discarded comment draft no longer moves to the next asset.

## Upgrading

- **Docker full setup:** update your copy of `docker-compose.yml` as well.
- **`APP_URL` with several addresses:** put the one for links and the SSO callback first.

Docker: pull `ghcr.io/grcforge/openisms-app:v3.11.1`. Bare metal: install the release package.
`GET /api/version` reports `3.11.1` afterwards.
