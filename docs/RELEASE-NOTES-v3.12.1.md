# OpenISMS v3.12.1 — security updates of dependencies

No database migrations and no change in behaviour, except for the e-mail sender (see below).

## Security

| Package | What changed |
|---|---|
| `adm-zip` 0.6.3 | CVE-2026-162149: reading a crafted ZIP archive could take a very long time and a lot of memory. OpenISMS uses the package for backup and restore. |
| `minimatch` 11.0.31 | GHSA-p9q2-3w37-w9wr. Indirect dependency of backend and frontend. |
| `nodemailer` 11.4.1 | CVE-2026-160626 affects the `service` presets. OpenISMS connects by host and port and does not use them; the update is a precaution. |

## Upgrading

- **Check the e-mail sender** under *Admin → SMTP* before the upgrade. It has to contain an address, for
  example `OpenISMS <isms@example.com>`. nodemailer 11 rejects a sender without an address, and no e-mail
  is sent. Send a test e-mail afterwards; *Test connection* does not check the sender.

Docker: pull `ghcr.io/grcforge/openisms-app:v3.12.1`. Bare metal: install the release package.
`GET /api/version` reports `3.12.1` afterwards.
