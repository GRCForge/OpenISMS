# OpenISMS v3.12.0 — access to single tasks, tokens end with a password reset, documents for pentests, audits and AI systems

Minor release with **one database migration** (automatic at the first start) and **two changes in
behaviour**: who may change a task, and what a password reset does to API tokens.

## Changed behaviour

### Tasks

Before, everyone with the permission `tasks.edit` or `tasks.delete` — by default also owners, IT staff
and DPOs — could change or delete every task. Now the task itself decides as well:

| Action | Allowed for |
|---|---|
| View details, edit, complete, reassign | Creator, assignee, members of the assigned group, users with the assigned role, assessors, administrators |
| Delete | Creator, assessors, administrators |

- The permission matrix still applies on top of this.
- The stored task counts. Assigning a task to yourself in the same request does not give access to it.
- Tasks created by the automation have no creator; the people responsible complete them as before.
- The same rule covers the MCP tools `isms_get_task`, `isms_update_task`, `isms_complete_task` and
  `isms_delete_task`, and two indirect ways: acknowledging a review reminder, and a risk treatment measure
  linked to a task of another record. In both cases a task you may not edit stays open.
- The interface shows only the buttons you may use. The API returns `can_edit` and `can_delete` per task.
- The task list is unchanged: it shows all tasks to everyone with `tasks.view`.

### Password reset and API tokens

A password reset — e-mail link, administrator or `isms_update_user` — now also revokes **all API tokens**
of that user, together with the password. Sessions already ended before. The audit log records the number
of tokens, never their values. Scripts and MCP clients of that account need a new token afterwards.

Changing your own password keeps your API tokens. The profile now shows how many are still valid, so you
can revoke them if you suspect misuse.

## New: documents for pentests, audits and AI systems

The document dialogs of pentests, audits and AI systems called endpoints that did not exist. They work now:
upload, list, download and delete, with the categories *pentest report*, *audit report* and
*AI documentation* in addition to the existing ones.

- Whoever may see the record may see its documents. The module must be switched on. Contracts stay hidden
  from IT staff and viewers.
- If the record is deleted, its documents are kept, as with vendors.
- `isms_list_documents` accepts `pentest`, `audit` and `ai_system`.
- New endpoints: `/api/pentests/{id}/documents`, `/api/compliance/audits/{id}/documents`,
  `/api/ai-act/{id}/documents`.

## Security

- Documents whose record has been deleted can be analysed or deleted (AI analysis, MCP) only by
  administrators and assessors. Before, the module permission was enough.

## Fixed

- The form to change your password appears for every local account. It was shown only for addresses
  containing `.local`.
- An unknown document category is refused with a clear message.

## Upgrading

- **Database:** the first start adds the columns `pentest_id`, `audit_id` (if missing) and `ai_system_id` to
  `documents`, with foreign keys, and three values to the document category. Existing rows are not changed.
  Back up the database first, as before every upgrade. Backups taken with 3.11.1 can be restored into 3.12.0.
- **Tasks:** check whether owners, IT staff or DPOs maintain tasks of other people. Assign those tasks to
  them or their group, or give them the assessor role.

Docker: pull `ghcr.io/grcforge/openisms-app:v3.12.0`. Bare metal: install the release package.
`GET /api/version` reports `3.12.0` afterwards.
