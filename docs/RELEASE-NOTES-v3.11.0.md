# OpenISMS v3.11.0 — clearer interface, corrected German texts

Minor release. No database migrations, no configuration changes, no API changes.

## Interface (#391)

- **Navigation:** sidebar groups can be collapsed and entries marked as favourites, so the long module
  list stays readable.
- **Confirm dialogs:** destructive actions ask in an accessible dialog of the application instead of the
  browser's own pop-up.
- **Unsaved changes:** leaving a form with unsaved input asks first.
- **Sign-in:** if single sign-on is configured, its button comes first; the local login stays available.
- **Readability:** no text is smaller than 12 px, and labels are linked to their form fields. A CI check
  (`scripts/check-ui.js`) guards the text size and the dialogs.

## German translation

A machine translation import in June 2026 had replaced good German texts with wrong ones. About 1,700
texts are corrected:

- 1,313 texts are back to the wording from before the import, wherever the English source is unchanged.
- The remaining texts from the import were reviewed; wrong ones were rewritten with the usual terms of
  ISO 27001, BSI IT-Grundschutz, NIS-2 and GDPR.
- The interface now addresses users formally throughout.

| English | was | now |
|---|---|---|
| Incidents | Störungen | Vorfälle |
| Controls | Steuerelemente | Maßnahmen |
| Open (status) | Öffnen | Offen |
| Inherent (risk) | Vererbt | Inhärent |
| Protection need | Schutz benötigt | Schutzbedarf |
| Refresh CVEs | Lebensläufe aktualisieren | CVEs aktualisieren |
| GDPR violation | DDR-Verletzung | DSGVO-Verstoß |

Only display texts changed. Stored data, exports of stored values and the API are not affected.

## Dependencies

- `mermaid` 12.4.1 → 13.0.0 (#389)
- Minor and patch updates in backend (#387) and frontend (#388)
- `SonarSource/sonarqube-scan-action` 9.0.0, CI only (#390)

## Upgrading

Nothing to do beyond the usual update. Docker: pull `ghcr.io/grcforge/openisms-app:v3.11.0`. Bare metal:
install the release package or let your updater pick up `v3.11.0`. `GET /api/version` reports `3.11.0`
afterwards.
