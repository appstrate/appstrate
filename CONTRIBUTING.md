# Contributing to Appstrate

Thank you for your interest in contributing to Appstrate! This guide covers everything you need to get started.

## Getting Help

- 💬 [Discord](https://discord.gg/5Js2CKWNnh) — quick questions, real-time chat with maintainers and the community
- 🐛 [GitHub Issues](https://github.com/appstrate/appstrate/issues) — bug reports, feature requests, and long-form proposals

## Code of Conduct

All participants are expected to follow our [Code of Conduct](./CODE_OF_CONDUCT.md).

## Ways to Contribute

There are many ways to contribute beyond writing code:

- **Bug reports** — File issues with reproduction steps (see below)
- **Documentation improvements** — Fix typos, clarify guides, add examples
- **Translations** — Help translate the UI between French and English (i18next, `apps/web/src/locales/`)
- **Bug triage and issue labeling** — Help categorize and reproduce reported issues
- **Community support** — Answer questions on [Discord](https://discord.gg/5Js2CKWNnh)
- **Design feedback and UI/UX improvements** — Suggest usability improvements, report confusing workflows, propose UI enhancements
- **Feature requests** — Describe problems and propose solutions (see below)
- **Code contributions** — Bug fixes, new features, refactoring, tests

## Reporting Bugs

Use the [bug report template](https://github.com/appstrate/appstrate/issues/new?template=bug_report.yml) on GitHub. Include steps to reproduce, expected vs. actual behavior, and your environment details (OS, Bun version, Docker version).

## Suggesting Features

Use the [feature request template](https://github.com/appstrate/appstrate/issues/new?template=feature_request.yml). Describe the problem you're solving, your proposed solution, and any alternatives you've considered.

## Submitting Code

### Prerequisites

- [Bun](https://bun.sh/) (v1.4.2+) — that's it for Tier 0
- [Docker](https://docs.docker.com/get-docker/) (with Compose v2) — only needed for Tier 1+ or testing Docker agent execution

### Development Setup

**Tier 0 (zero-install, recommended for most development):**

```sh
git clone https://github.com/<your-username>/appstrate.git
cd appstrate
bun install
cp .env.example .env
bun run dev         # → http://localhost:3000
```

No Docker, no PostgreSQL, no Redis. Appstrate boots with PGlite (embedded database), filesystem storage, and in-memory adapters. This is sufficient for frontend work, API development, and most backend changes.

**Tier 3 (full stack, for Docker execution or production-like testing):**

```sh
bun run setup -- --tier 3   # installs dependencies, writes .env, starts the Docker services, builds
# → uncomment DATABASE_URL, REDIS_URL and S3_BUCKET in .env
bun run dev                 # → http://localhost:3000 (boot applies the migrations)
```

See the [Progressive Infrastructure](./README.md#progressive-infrastructure) section in the README for all 4 tiers.

The `.env.example` ships with dev-ready defaults — no manual secret generation needed. For production, regenerate all secrets (see comments in `.env`).

**If you modify `sandbox/sidecar/` or `sandbox/runners/pi/`**, rebuild the runtime images:

```sh
bun run build-runtime    # rebuilds BOTH appstrate-sidecar and appstrate-mcp-runner-pi
```

No command rebuilds one of the two. `SIDECAR_IMAGE` and `RUNNER_IMAGE_PI` are a version contract: the sidecar starts the `pi` runner and speaks MCP to the sandbox server it executes, and both change in the same commit.

A pair built from two different commits starts normally, passes every health check, then fails sandbox runs with an error that names neither image. Both images are stamped with the git revision they were built from, and the platform warns at boot when the two stamps disagree.

The other runner images are built by `bun run docker:build:runners`.

### Useful Commands

| Command                        | Description                                                |
| ------------------------------ | ---------------------------------------------------------- |
| `bun run setup`                | One-command dev bootstrap (first time)                     |
| `bun run dev`                  | Start API + web (turbo, hot-reload)                        |
| `bun run check`                | The full quality gate — task list in `AGENTS.md`           |
| `bun test`                     | All tests in one process — requires Docker                 |
| `bun run test:tier0`           | All tests on PGlite, split across processes — no Docker    |
| `bun run test:tier3`           | Same on real services, which it starts — requires Docker   |
| `bun test apps/api/test/unit/` | Unit tests only (fast, no DB)                              |
| `bun run build`                | Build frontend + shared packages                           |
| `bun run db:migrate`           | Apply database migrations                                  |
| `bun run verify:openapi`       | OpenAPI spec validation                                    |
| `bun run audit:deps`           | Known-CVE scan of `bun.lock` — CI job, not part of `check` |

**Working on the Firecracker execution backend?** It's an opt-in built-in module (`apps/api/src/modules/firecracker/`, not in the default `MODULES`). The privileged engine runs as the `appstrate-runner` daemon (`bun run firecracker:runner`) and needs a Linux KVM host (`/dev/kvm`) — on macOS, run it inside a Lima VM with nested virtualization. Guest artifacts build via `bun run firecracker:build`. Architecture + dev workflow: [`docs/architecture/FIRECRACKER.md`](./docs/architecture/FIRECRACKER.md).

### Branch Naming

- `feat/<short-description>` — New features
- `fix/<short-description>` — Bug fixes
- `docs/<short-description>` — Documentation
- `refactor/<short-description>` — Refactoring

### Commit Messages

Follow [Conventional Commits](https://www.conventionalcommits.org/):

```
feat: add webhook retry configuration
fix: prevent duplicate cron runs
docs: update API overview table
refactor: extract credential validation into service
```

### Code Style

- **TypeScript**: Strict mode, oxlint (`oxlint.config.ts`), Prettier (semi, doubleQuote, trailingComma: all, printWidth: 100)
- **No `console.*`**: Use `@appstrate/core/logger` (pino JSON)
- **Validation**: Zod 4 for request bodies, AJV for dynamic manifest schemas
- **Testing**: `bun:test` with `it()` (not `test()`)
- **Language**: French for user-facing text (i18next), English for code and comments

### Commit Signing

We recommend signing your commits with GPG or SSH keys. This is not currently required but may become mandatory for maintainers in the future.

```sh
# GPG
git config commit.gpgsign true

# SSH
git config gpg.format ssh
git config user.signingkey ~/.ssh/id_ed25519.pub
git config commit.gpgsign true
```

### Pull Request Process

1. Create a feature branch from `main`
2. Make your changes with clear, focused commits
3. Update the page under `docs/site/` when the change alters what a user sees, runs or configures
4. Ensure `bun run check` and the tests your change touches pass
5. Open a PR against `main` with a clear description and the template's **Documentation** section filled in
6. Wait for CI checks and code review
7. Squash and merge after approval

### Required Checks (maintainers)

The `Protect main` ruleset blocks a merge until these check-runs pass or are skipped:

| Check                                                   | Workflow    |
| ------------------------------------------------------- | ----------- |
| `check`                                                 | `check.yml` |
| `Package resolves for consumers (packages/core)`        | `check.yml` |
| `Package resolves for consumers (packages/afps-shared)` | `check.yml` |
| `Schema catalog matches the migration chain`            | `check.yml` |
| `Unit tests`                                            | `test.yml`  |
| `Integration tests`                                     | `test.yml`  |
| `Platform container health e2e`                         | `test.yml`  |
| `EE container health e2e`                               | `test.yml`  |
| `Runtime container e2e`                                 | `test.yml`  |
| `E2E tests`                                             | `test.yml`  |

Three of them run on a PR only in some cases, and report `skipped` otherwise:

- `Integration tests` runs with the `integration` label, and on `main`.
- `Runtime container e2e` runs with the `e2e` label, and on `main`.
- `E2E tests` runs in those same two cases, and on any PR that changes `apps/web/**`, `packages/ui/**`, `packages/module-chat/src/ui/**`, `e2e/**`, the root `package.json`, `bun.lock` or `test.yml`. Add the `e2e` label for a change outside those paths that the Playwright suite exercises (API, runtime).

`skipped` satisfies a required check, but a job that is never created does not: that PR stays blocked forever. So gate an optional job with an `if:` on the job, never with a filter on the workflow, and require a new check only once it reports on an ordinary PR.

To read the live ruleset: `gh api repos/appstrate/appstrate/rulesets/14614228`. A `PUT` on it **replaces** the whole ruleset, so read it and merge into it rather than writing a body from scratch.

### Review Criteria

- Quality gate passes (`bun run check`) and CI is green
- Changes match the PR description
- No unrelated changes bundled
- New features include tests
- API changes include OpenAPI spec updates
- A change to a request the SPA sends includes a test that pins the emitted payload (see `apps/web/AGENTS.md`, Tests) — the typed client checks shapes, not values

## Contributor License Agreement (CLA)

By submitting a pull request, you agree to the [CLA](https://cla-assistant.io/appstrate/appstrate). The CLA Assistant bot will guide you through the process on your first PR.

## Response Times

We aim to provide timely feedback on all contributions:

- **Issue acknowledgment**: Within 5 business days
- **Bug triage**: Within 10 business days
- **PR first review**: Within 10 business days
- **Security reports**: Within 48 hours (see [SECURITY.md](SECURITY.md))

These are goals, not guarantees. We appreciate your patience as the project grows.

## Recognition

All contributors are recognized in our release notes. Significant contributions may be highlighted in the project's changelog. We value every contribution — code, documentation, bug reports, and community support.

## License

By contributing, you agree that your contributions will be licensed under the [Apache License 2.0](./LICENSE).
