# OpenISMS v3.10.4 — security release

**Upgrade promptly if you use the MCP server, delegate `users.edit` or give roles other than
administrator access to incidents or contracts.** No database migrations.

The fixes come from a code audit of the backend, the frontend, the installer and the release workflow.

## Security

| Area | What changed |
|---|---|
| MCP server | The tools follow the record visibility of the web UI: own assets only for roles that see only their own, incidents within the scope of the role, contracts hidden from IT staff and viewers. |
| MCP server | `isms_create_user` and `isms_update_user` no longer return secret fields of the account. |
| MCP server | The technical user behind `MCP_SECRET` can no longer create or revoke API tokens, acknowledge policies or sign off management reviews. |
| MCP server | A session token from before a password change is refused, as in the REST API. |
| Users | Changing the password or e-mail address of an account with administrative permissions requires `admin.roles`; `users.edit` alone is not enough. |
| Incidents | Risks, assets and vendors list only linked incidents within the caller's scope, with summary fields. |
| Contracts | IT staff and viewers can no longer open contracts by id, including versions, analyses and links from assets or controls. |
| Dashboard | The activity list no longer contains before/after values and IP addresses. |
| Training, notifications | Employees see only their own training participation; users without a role get only their own notifications. |
| Audit log | MCP entries carry the integrity signature. Deletions of documents and policies, API token changes and review sign-offs are logged; passkey logins keep the IP address. |
| E-mail | Names are escaped in reminder e-mails. |
| Installer | `.env` is readable by its owner only; a new Docker installation gets a generated database password. |
| Dependencies | `minimatch` 11.0.13 (GHSA-3924-r96c-gp9w). |

If you use the MCP server, check who had access to it and consider resetting two-factor
authentication for accounts that were created or changed through `isms_create_user` or
`isms_update_user`.

## Fixed

- Download buttons and document links work again; they answered `401` in assets, policies, pentests,
  incidents, audits, vendors and the AI Act module.
- The user import works. Imported users set their password through "forgot password" or use SSO.
- About 25 MCP tools failed because their values did not match the database; see below.
- `isms_delete_incident` marks the incident as deleted instead of removing it.
- The compose files pass `ADMIN_PASSWORD`, `TRUST_PROXY_HOPS` and `OIDC_*` to the container.
- `install.sh`: local single-container build, installation from the release archive and Swagger UI behind nginx.
- The release workflow no longer deletes the platform images that belong to a published tag. Images of
  earlier versions may be affected; if a pull fails, use v3.10.4.

## Upgrading

- **Docker with `OIDC_*` in `.env`:** these values were ignored so far. They now apply and take
  precedence over the SSO settings in the app. Check or remove them before the upgrade.
- **Docker, compose file:** update your copy of the compose file as well to get the new variables.
- **Existing installations:** set the mode of `.env` once with `chmod 600 .env`. An update of a
  bare-metal installation does this itself.
- **MCP clients:** the accepted values of several tools changed to those of the database, e.g.
  `isms_create_assessment` takes confidentiality, integrity and availability as 1–5, and accepting a
  risk needs `acceptance_document_id`. `isms_delete_control` deletes custom controls only. Clients
  read the new schemas when they connect.

Docker: pull `ghcr.io/grcforge/openisms-app:v3.10.4`. Bare metal: install the release package.
`GET /api/version` reports `3.10.4` afterwards.
