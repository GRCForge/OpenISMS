# Contributing to OpenISMS

Thank you for your interest in contributing to OpenISMS! This document outlines
how to set up your development environment, report issues, and submit changes.

## Table of Contents

- [Code of Conduct](#code-of-conduct)
- [Ways to Contribute](#ways-to-contribute)
- [Development Setup](#development-setup)
- [Branch Strategy](#branch-strategy)
- [Language](#language)
- [Documentation and Wiki](#documentation-and-wiki)
- [Commit Messages](#commit-messages)
- [Submitting a Pull Request](#submitting-a-pull-request)
- [Code Style](#code-style)

---

## Code of Conduct

This project follows the [Contributor Covenant Code of Conduct](CODE_OF_CONDUCT.md).
By participating, you agree to uphold this code. Please report unacceptable
behavior to **maximilian@herz.dev**.

---

## Ways to Contribute

| Type | How |
|---|---|
| **Bug report** | Open a GitHub Issue with steps to reproduce, expected vs. actual behavior, and your environment (OS, Node.js version, browser). |
| **Feature request** | Open a GitHub Issue describing the use case and why the feature belongs in an ISMS tool. |
| **Code change** | Fork the repository, create a branch (see below), make your changes, and open a Pull Request. |
| **Documentation** | Improvements to README, `docs/`, the wiki (sources in `wiki/`), inline comments, or OpenAPI descriptions are always welcome. |
| **Security vulnerability** | **Do not** open a public issue. Email **maximilian@herz.dev** directly. |

---

## Development Setup

### Prerequisites

- **Node.js** ≥ 26.12.1 (enforced by the `engines` field and the Docker base image)
- **PostgreSQL** 15 or newer (since v3.0.0 — MySQL is no longer supported)
- **Apache AGE** matching your PostgreSQL major version — optional. It powers
  the relationship analysis; without it everything else still works. The
  quickest way to get both is the database container from `docker-compose.yml`
  (`apache/age:release_PG18_1.8.0`).
- **Git**

### 1. Clone and install

```bash
git clone https://github.com/grcforge/openisms.git
cd openisms

# Backend
cd backend && npm ci && cd ..

# Frontend
cd frontend && npm ci && cd ..
```

### 2. Configure the backend

Create `backend/.env` based on the example below:

```env
DB_HOST=localhost
DB_PORT=5432
DB_NAME=openisms
DB_USER=openisms
DB_PASSWORD=changeme
JWT_SECRET=changeme-very-long-random-string
SESSION_SECRET=changeme-another-long-random-string
ENCRYPTION_KEY=changeme-separate-aes-key-for-secrets-at-rest
PORT=3001
```

### 3. Start the development servers

```bash
# Terminal 1 — backend (auto-restarts on change via node --watch)
cd backend && npm run dev

# Terminal 2 — frontend (Vite dev server with HMR)
cd frontend && npm run dev
```

The app is available at **http://localhost:5173** (proxied to the backend on port 3001).

### 4. Run the build

```bash
cd frontend && npm run build
```

TypeScript errors will fail the build — ensure `tsc` passes before opening a PR.

---

## Branch Strategy

All changes are developed on versioned branches, **never directly on `main`**.

| Change type | Branch name | Example |
|---|---|---|
| New feature | `release/vX.(Y+1).0` | `release/v3.0.0` |
| Bug fix / minor improvement | `release/vX.Y.(Z+1)` | `release/v2.2.2` |
| Security fix | `security/vX.Y.(Z+1)` | `security/v2.2.2` |
| Breaking change | `release/v(X+1).0.0` | `release/v3.0.0` |

Check the current version in `VERSION`, `backend/package.json`, and
`frontend/package.json` before creating a new branch. Do not bump version
numbers yourself — that happens on merge to `main`.

---

## Language

**English** is the project language for everything written for the project's
history and its readers:

- commit messages (subject and body)
- pull request titles and descriptions, review comments, issues
- documentation in `docs/` and `wiki/`, release notes, the README

The user interface is translated through Crowdin (see the
[Translation Style Guide](docs/TRANSLATION_STYLEGUIDE.md)); its German and
Spanish strings are the exception, not the rule.

---

## Documentation and Wiki

The [GitHub wiki](https://github.com/GRCForge/OpenISMS/wiki) is generated from
the repository on every merge to `main`; edits made directly in the wiki are
overwritten. To change it:

- the large guides (features, configuration, security, MCP), `SECURITY.md`,
  this file and the release notes are edited in place — they are published as
  wiki pages
- wiki-only pages (Home, Getting Started, FAQ, Troubleshooting, …) live in
  `wiki/`
- link between files with normal relative Markdown links; the build turns them
  into wiki links

Check your change before opening the pull request — every link and anchor must
resolve:

```bash
node scripts/build-wiki.js --check     # validate
node scripts/build-wiki.js             # write the wiki to build/wiki for a preview
```

Publishing is done by the `Wiki` workflow (`.github/workflows/wiki.yml`) with
`scripts/build-wiki.js`. GitHub creates the wiki repository only when the wiki
is enabled (Settings → General → Features → Wikis) and a first page has been
saved once in the web UI. Until then the publish job skips with a warning
("Wiki not created yet") instead of failing; the first run afterwards replaces
that page with the generated wiki.

---

## Commit Messages

Use [Conventional Commits](https://www.conventionalcommits.org/), written in
English:

```
<type>(<scope>): <short summary>

[optional body]
```

Common types: `feat`, `fix`, `perf`, `refactor`, `docs`, `ci`, `chore`.

Examples:

```
feat(risks): add residual-risk calculation to assessment view
fix(auth): prevent session fixation on OIDC callback
perf(db): add index on assessments(is_current, assessed_at)
docs: update README with Docker Compose example
```

Keep the subject line under **72 characters**. The body explains *why*, not *what*.

---

## Submitting a Pull Request

1. Fork the repository and create your branch from the correct `release/` base
   (see [Branch Strategy](#branch-strategy)).
2. Make sure `cd frontend && npm run build` passes without errors.
3. Describe your changes clearly in the PR description:
   - What problem does it solve?
   - How was it tested?
   - Are there any breaking changes or migration steps?
4. Link any related issues with `Fixes #<number>` or `Closes #<number>`.
5. A maintainer will review your PR. Please be patient — this is a small team.

> **Note:** The project maintainer merges PRs centrally and handles version
> bumps. Do not modify `VERSION` or bump `package.json` versions in your PR
> unless explicitly asked.

---

## Code Style

### Backend (Node.js / Express)

- `'use strict';` at the top of every file.
- No transpilation — plain CommonJS, running on the Node.js ≥ 26.3 required by `package.json`.
- Error handling: always return `res.status(5xx).json({ error: e.message })`
  rather than leaking stack traces.
- Database access: use Sequelize models and parameterised queries — no raw SQL
  with string interpolation.

### Frontend (React / TypeScript)

- Strict TypeScript — avoid `any` unless genuinely necessary.
- Tailwind CSS utility classes only; no inline styles.
- No text below 12px (`text-xs`), no browser `confirm()`/`alert()`: use
  `useConfirm()` and toasts. `node scripts/check-ui.js` checks both.
- Forms in dialogs use `useUnsavedChanges()`, so closing them asks first.
- Components live in `src/components/`, pages in `src/pages/`.
- Keep comments to a minimum: only document non-obvious *why*, not *what*.
- Do not add bundle dependencies without considering the size impact
  (check Vite's build output).

### Security

- Never commit secrets, credentials, or `.env` files.
- Validate all user input at API boundaries.
- Follow OWASP Top 10 guidelines — SQL injection, XSS, and CSRF are
  zero-tolerance.
