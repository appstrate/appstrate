# Appstrate — Developer Guide

Appstrate is an open-source platform for running autonomous AI agents, with a sandbox (Docker containers or a Firecracker microVM) for the ones that execute code. A user signs up, connects OAuth/API key services (Gmail, ClickUp), clicks "Run", and the AI agent processes their data autonomously: its loop runs in the platform, and a temporary sandbox is started beside it only when the agent declares a terminal, files or another local integration. Agents can also be scheduled via cron, imported from ZIP files, and extended with agent skills.

This is the single instruction file for this directory: every coding agent reads it, whichever filename it looks for. `CLAUDE.md` next to it is a one-line `@AGENTS.md` import and holds no content of its own — never add a rule there. Same rule in `apps/api`, `apps/web` and `apps/cli` — though `apps/cli/AGENTS.md` is a different kind of document: an operating manual for an agent driving a live instance, not conventions for changing the code there.

> **Deep references** (read on demand, not loaded every session):
>
> - Env vars → `docs/ENV.md` (authoritative: `@appstrate/env` Zod schema)
> - Public documentation (docs.appstrate.com) → `docs/site/` (pages) and `docs/web/` (the static site, outside the workspaces): update the page in the same PR when a change alters what a user sees, runs or configures, and fill the PR template's **Documentation** section either way (the pages updated, or that no documented behaviour changes)
> - AFPS integration model → `docs/architecture/INTEGRATIONS_RUNTIME.md`
> - Sidecar protocol → `docs/architecture/SIDECAR.md`
> - Run cost tracking → `docs/architecture/RUN_COST.md`
> - Observability (OpenTelemetry) → `docs/architecture/OBSERVABILITY.md`
> - Casing policy → `docs/CASING_CONVENTIONS.md`
> - Quality-gate forensics (the knip false red and the comment-line `codecov/patch` red, in full) → `docs/QUALITY_GATE.md`
> - Test tiers, preload, conventions and DB isolation (full guide) → `.claude/skills/testing/SKILL.md`
> - Per-area guides (and which is not one) → § "Per-area guides" below

## Quick Start

> **Self-hosting (production)?** Use the one-liner installer: `curl -fsSL https://get.appstrate.dev | bash`. See `examples/self-hosting/README.md`. The instructions below are for **development**.

**Tier 0 (zero-install — recommended for development):**

```sh
bun install
cp .env.example .env
bun run dev                   # PGlite + filesystem + in-memory → :3000
```

No Docker, no PostgreSQL, no Redis. After signup, the onboarding flow guides the user to create their first organization.

**Tier 3 (full stack with Docker):**

```sh
bun run setup                 # Interactive tier selection, starts Docker, migrates DB, builds
bun run dev
```

### Commands

| Command                  | Description                                                                                                                                 |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun install`            | Install dependencies (use `--frozen-lockfile` in CI)                                                                                        |
| `bun run dev`            | Start API (:3000) + Vite build --watch (turborepo)                                                                                          |
| `bun test`               | Run all tests (bun:test). Docker-dependent tests skip unless `TEST_DOCKER=1` — always on in CI                                              |
| `bun run check`          | The quality gate — 23 task names in one turbo invocation. The list, and the steps that lie: § "Quality Gate — and the signals it lies with" |
| `bun run build`          | Build everything (turbo build)                                                                                                              |
| `bun run db:generate`    | Generate Drizzle migrations from schema changes                                                                                             |
| `bun run db:migrate`     | Apply migrations manually (rarely needed — boot migrates on start)                                                                          |
| `bun run db:squash`      | Fold the migrations up to the upgrade floor into one baseline (`packages/db/README.md`)                                                     |
| `bun run verify:openapi` | Validate OpenAPI spec (structural + lint, 0 errors required)                                                                                |

### Docker Compose (Tier 1-3)

Every service in `docker-compose.dev.yml` sits behind a `profiles:` gate, so `docker compose -f docker-compose.dev.yml up -d` starts **nothing**. Use the tier scripts below, or pass the profile yourself (`minimal` | `standard` | `full`).

- **`docker-compose.dev.yml`** — Development services with profiles:
  - `bun run docker:dev:minimal` — Tier 1: PostgreSQL only
  - `bun run docker:dev:standard` — Tier 2: PostgreSQL + Redis
  - `bun run docker:dev` — Tier 3: PostgreSQL + Redis + MinIO
- **`docker-compose.yml`** — Self-hosting / production (images from GHCR)
- **`docker:prod`** script — `docker compose --profile prod up -d` (full stack)
- **`deploy/docker-compose.yml`** — the deployment that runs `app.appstrate.com`, driven by Coolify. NOT a template and not merged with `examples/self-hosting/`: its service names are wired to live domains, so renaming one deletes the routing. It requires `MODULES` (`${MODULES:?}`), which must name `@appstrate/module-billing`. See `deploy/README.md`.

## Stack — Critical Constraints

| Constraint     | Details                                                                                                                                                                                                                                                                                                                 |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Runtime        | **Bun** everywhere — NOT node. Bun auto-loads `.env`                                                                                                                                                                                                                                                                    |
| API framework  | **Hono** — NOT `Bun.serve()` (need SSE via `streamSSE`, routing, middleware)                                                                                                                                                                                                                                            |
| Docker client  | **`fetch()` + unix socket** — NOT dockerode (socket bugs with Bun). See `services/docker.ts`                                                                                                                                                                                                                            |
| Database       | **PostgreSQL 16** + Drizzle ORM (postgres.js). PGlite (embedded WASM Postgres) when `DATABASE_URL` is absent                                                                                                                                                                                                            |
| DB security    | **No RLS** — app-level security, all queries filter by `orgId` (+ `spaceId` for space-scoped resources)                                                                                                                                                                                                                 |
| Logging        | **`@appstrate/core/logger`** (pino JSON to stdout) — no `console.*` calls; `apps/api` builds its instance from it in `lib/logger.ts` — import that one there                                                                                                                                                            |
| Auth           | **Better Auth** cookie sessions + `X-Org-Id` + `X-Space-Id` headers. Email/password + optional Google/GitHub/Microsoft social (opt-in via env). Optional email verification (opt-in via SMTP env). API key (`apst_` prefix) tried first, then cookie. `Appstrate-User` header for end-user impersonation (API key only) |
| Validation     | **Zod 4** for all request body/query validation + JSONB safe narrowing. **AJV** only for dynamic manifest schemas                                                                                                                                                                                                       |
| Env validation | **`@appstrate/env`** (Zod schema) is the single source of truth — not `.env.example`. Full table: `docs/ENV.md`                                                                                                                                                                                                         |
| Redis          | **Redis 7+** — BullMQ scheduler, distributed rate limiting (`rate-limiter-flexible`), cancel Pub/Sub, OAuth PKCE state                                                                                                                                                                                                  |
| Storage        | **S3** (`@aws-sdk/client-s3`) via `@appstrate/core/storage-s3` — configurable endpoint for MinIO/R2                                                                                                                                                                                                                     |
| Frontend       | **React 19** + Vite + React Router v8 + React Query v5 + Zustand                                                                                                                                                                                                                                                        |
| Styling        | **Tailwind CSS 4** (`@tailwindcss/vite`, dark theme)                                                                                                                                                                                                                                                                    |
| Build          | **Turborepo** + Bun workspaces. Backend has no build step — Bun resolves `.ts` directly                                                                                                                                                                                                                                 |

## Code Conventions

- **TypeScript strict mode**
- **No Node APIs** -- use Bun equivalents (`Bun.CryptoHasher`, `Bun.file`, etc.)
- **French UI text** via i18next (`fr` default, `en`), English code/comments
- **Conventional Commits**: `feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `chore:`
- **Zod 4**, never Zod 3: `z.url()`, not `z.string().url()`
- **bun:test** with `it()` -- NOT `test()`, NOT vitest/jest
- **File naming**: `*.test.ts` -- NOT `*.spec.ts`

## Navigating the Codebase

Layout is discoverable (`ls`, workspace globs in the root `package.json`). What is not discoverable — the tree's intent, the import surface, and which guide owns which area — is below.

### Monorepo Structure (Turborepo + Bun workspaces)

```
appstrate/
├── apps/
│   ├── api/src/              # Hono API server (:3000)
│   │   ├── routes/           # Route handlers (one file per domain)
│   │   ├── services/         # Business logic, Docker, adapters, scheduler
│   │   ├── modules/          # Built-in modules -- routes + RBAC, NO owned schemas; modules/README.md owns the list
│   │   ├── openapi/          # OpenAPI 3.1 spec (source of truth for every endpoint)
│   │   └── middleware/       # Auth, rate-limit, guards
│   ├── cli/                  # `appstrate` on npm (unscoped) -- channel-aware install + self-update + doctor
│   └── web/src/              # React 19 SPA (Vite + React Query v5 + Zustand)
│       ├── pages/            # Route pages (React Router v8)
│       ├── hooks/            # React Query + SSE realtime hooks
│       ├── components/       # UI components
│       └── stores/           # Zustand stores (auth, org, profile)
├── packages/
│   ├── core/                 # @appstrate/core -- shared validation, storage, utilities (published on npm)
│   ├── afps-shared/          # @appstrate/afps-shared -- zero-internal-dep leaf: bundle/SSRF/credential helpers (published on npm; must be released BEFORE any core release that bumps its range)
│   ├── ui/                   # @appstrate/ui -- React design system (shadcn components, schema-form, widgets) -- private workspace pkg, consumed by apps/web AND packages/module-chat
│   ├── afps-runtime/         # @appstrate/afps-runtime -- portable AFPS bundle runner + signing + conformance + `afps` CLI
│   ├── runner-pi/            # @appstrate/runner-pi -- Pi run driver + the sidecar's operator env keys (SIDECAR_OPERATOR_ENV_KEYS lives here)
│   ├── mcp-transport/        # @appstrate/mcp-transport -- MCP SDK adapter consumed by the API, the CLI, the sidecar, runner-pi and module-chat
│   ├── db/                   # @appstrate/db -- Drizzle ORM + Better Auth (ALL tables, incl. the ones modules read/write)
│   ├── env/                  # @appstrate/env -- Zod env validation (authoritative source)
│   ├── emails/               # @appstrate/emails -- Email templates + rendering
│   ├── shared-types/         # @appstrate/shared-types -- Drizzle InferSelectModel re-exports
│   ├── module-*/             # @appstrate/module-{billing,chat,claude-code,codex,observability} -- workspace modules; only module-chat is in the MODULES default
│   └── connect/              # @appstrate/connect -- OAuth2/PKCE, API key, credential encryption (v1 envelope + multi-key keyring)
├── sandbox/                  # What runs in a run's sandbox: the sidecar image (sidecar/) + per-runtime MCP runner images (runners/: node, bun, python, uv, binary, pi)
└── system-packages/          # System package `.afps` archives -- integrations only (`ls system-packages/` for today's set); a local integration carries its MCP server inside its archive
```

### Workspace Imports

Import from workspace packages using their published subpaths. **Core has no barrel** — import each module by subpath.

- `@appstrate/core/*` — validation, zip, naming, dependencies, integrity, semver, version-policy, system-packages, form, schemas, logger, env, storage, ssrf, dist-tags, module, permissions, integration, mcp-server, sidecar-types
- `@appstrate/db/schema` -- Drizzle schema. **Every** table lives here, including the ones a module reads/writes (`schema/oidc.ts`, `schema/webhooks.ts`, …). Modules own no schema, no migrations, no `schema.ts` of their own
- `@appstrate/db/client` -- `db` + `listenClient`
- `@appstrate/env` -- `getEnv()` (Zod-validated, cached, fail-fast)
- `@appstrate/connect` -- OAuth2/PKCE, credential encryption (v1 envelope + multi-key keyring)
- `@appstrate/afps-runtime` -- portable bundle loader + signing + sinks + Pi runner
- `@appstrate/mcp-transport` -- MCP SDK adapter (serveDualEraPost, serveModernPost, createMcpHttpClient; `/testing` holds its fake servers)
- `@appstrate/shared-types` -- Drizzle InferSelectModel re-exports
- `@appstrate/emails` -- Email template rendering

### Per-area guides

Loaded only when working there — each is the copy that gets updated:

- **`apps/api/AGENTS.md`** — backend conventions: multi-tenant filtering, request pipeline, route guards, RBAC, rate limiting, package versioning, Zod/AJV validation, and the headless platform (spaces, end-users, webhooks, idempotency, API versioning, OpenAPI spec).
- **`apps/web/AGENTS.md`** — `apps/web` + `packages/ui` conventions: i18n, Tailwind 4, typed API client, React Query keys, SSE hooks, feature gating, Rules-of-React gate.
- **`apps/cli/AGENTS.md`** — the odd one out: an operating manual for an agent driving a live instance, not conventions for changing `apps/cli` itself.
- **`apps/api/src/modules/README.md`** — module authoring: lifecycle, permissions, hooks, database ownership rules.

## Architecture

```
User Browser (BrowserRouter SPA)  Platform (Bun + Hono :3000)
     |                                |
     |-- Login/Signup --------------->|-- Better Auth (cookie session)
     |-- / (Agent List) ------------->|-- GET /api/agents
     |-- PUT .../input-settings ----->|-- schema.ts (AJV) → services/state/ (Drizzle)
     |-- GET /api/integrations/ ----->|-- routes/integrations.ts → OAuth2 flow / API key
     |      connect/start (browser),  |     storage
     |      POST .../connect/submit   |
     |-- POST .../{name}/run -------->|-- validate → create run → executeAgentInBackground()
     |                                |-- run gate → Pi loop IN THIS PROCESS (run-launcher/in-process.ts)
     |                                |     tool sources: @appstrate/platform, {ns}__api_call and
     |                                |     remote MCP (credential proxy core), local → sandbox
     |<-- SSE (replay + live) --------|-- the run's transcript, paged then live
     |   Realtime (LISTEN/NOTIFY) ----|-- pg_notify on runs + transcript_entries → SSE
     |   Scheduler (BullMQ + Redis) --|-- distributed cron, exactly-once, same execute path
     |                                |
     |   Sandbox: only for a run that carries a local-source integration (SANDBOX_ADAPTER).
     |   Docker backend — network appstrate-exec-{runId} (internal bridge)
     |   ┌─ Sidecar Container (alias "sidecar") ──────────────┐
     |   │  RUN_TOKEN, PLATFORM_API_URL, SIDECAR_AUTH_TOKEN   │
     |   │  control port: /mcp ({ns}__{tool} of the local     │
     |   │    integrations), /integrations, /workspace/*      │
     |   ├─ Runner containers (one per local integration) ────┤
     |   │  @appstrate/sandbox → RUNNER_IMAGE_PI (terminal    │
     |   │    and files on the workspace); RUNNER_IMAGE_*     │
     |   └────────────────────────────────────────────────────┘
```

A run that carries no local-source integration starts no container. One that carries one gets a sandbox from the instance's backend (`run-loop/sandbox-session.ts`), started beside the loop and stopped when the loop ends. Images pre-pulled by the Docker backend's `initialize()` and kept warm afterwards by the runtime-image warmer (`services/orchestrator/runtime-image-warmer.ts`: reconciles one `appstrate-imagepin-*` holder container per image, so host-level `docker image prune -a` can't put a cold pull back on the run-boot path). Full sidecar protocol: `docs/architecture/SIDECAR.md`.

The platform, `SIDECAR_IMAGE` and `RUNNER_IMAGE_PI` are a **version contract**, not three independent knobs: the platform drives the sidecar, the sidecar starts the `pi` runner, and the sandbox server that runner executes ships with the platform; all of it changes in the same commit, and a trio that disagrees boots fine then fails sandbox runs with an opaque error naming none of the three. The env schema (`@appstrate/env`, via `findRuntimeImageTagMismatch` from `@appstrate/core/image-ref`) **fails boot** on a disagreement — a cross-field rule like the S3/APP_URL ones, not conditioned on `SANDBOX_ADAPTER`. The two halves are not symmetric: `SIDECAR_IMAGE` and `RUNNER_IMAGE_PI` are always compared to each other literally (every compose file sets both from one `${APPSTRATE_VERSION}`), while the platform joins only when all three values are **release versions**. That predicate is the load-bearing part: the platform's version is `APP_VERSION`, baked into the image by the Dockerfile (`ARG` → `ENV`, fed by the release workflow's tag), i.e. a git ref name, so it can equal an image tag only in the one family (`{{version}}`) the two namespaces share. Comparing it against the other three families `release.yml` publishes for the same image (`latest` — the documented compat fallback —, `{{major}}.{{minor}}`, `sha-<sha>`) or against a non-release build stamp (`dev`, the ARG default and source-run fallback; `health-container-e2e`, what the health e2e job builds with, against `:local` images) does not detect skew, it makes the rule unsatisfiable, so any of those takes the platform out of the trio and the rule degrades to the pair rule, which is what keeps dev boxes, preview deployments, that CI job and `:latest` consumers booting. A digest-pinned ref (either half) is exempt outright. Same tag, two builds (`:latest` rebuilt on one side only) is what tag comparison cannot see: after the pre-pull, `services/orchestrator/runtime-image-pair.ts` **warns** when the two images carry different `org.opencontainers.image.revision` stamps. `bun run docker:build:runtime` (alias `build-runtime`) builds BOTH images with the same stamp; the other MCP runner images (`RUNNER_IMAGE_*`) are outside the contract and built by `bun run docker:build:runners`. Under `SANDBOX_ADAPTER=firecracker` the guest rootfs joins the contract at the runner handshake: the daemon reports the release its artifacts were installed from, and `initialize()` refuses one that differs from `APP_VERSION` under the same release-version predicate (`releaseVersion`), naming `FIRECRACKER_ARTIFACTS_VERSION` as the fix (`docs/architecture/FIRECRACKER.md`).

**Run liveness is two-phase** (`services/run-watchdog.ts`, same split as Kubernetes `startupProbe` vs `livenessProbe`): a run with no event yet is bounded by `runs.boot_deadline_at` (`RUN_BOOT_DEADLINE_SECONDS`, default 300s); a run whose heartbeat goes quiet is failed past `RUN_STALL_THRESHOLD_SECONDS` (default 60s). For a loop this process hosts, the run gate beats while the run waits for a slot (`run-loop/run-gate.ts`), then the loop's own pump beats from the moment the run is `running` until its terminal (`startRunHeartbeat`, `services/run-heartbeat.ts`); a remote runner beats through its signed routes. Each predicate finalises with its own error.

### AFPS Integrations (summary)

Outbound third-party API access flows through **integrations** (agent-driven connection model). An integration declares `source.kind: "local"` (one runner per integration in the run's sandbox, `node|bun|python|uv|binary|pi`) or `"remote"` (MCP over Streamable HTTP). Credentials are injected by the platform's credential proxy core for `{ns}__api_call` and remote MCP servers, and by the sandbox's sidecar for a local runner (env-delivery or per-run MITM proxy), never read by the integration's MCP server. A run that carries a local integration (`@appstrate/sandbox`, the terminal and files, among them) on an instance with no sandbox backend is refused at launch with `409 sandbox_backend_missing`. OAuth scopes inferred per-agent from `tools[]` selection.

Agent manifest splits dependency from config: version on `dependencies.integrations.<id>` (flat semver), tool/scope/auth selection and `required` in top-level `integrations_configuration.<id>`. A declared integration binds 0..N connections — a run with nothing to bind, a layer set to `[]` or an integration switched off in the space starts without it, and its launch answers an `integration_unbound` / `integration_not_active` warning — and 1..N only when `required: true`, which turns that absence into a 409 and makes the integration count even when it selects no tool or scope. Single read/write path: `parseManifestIntegrations` / `writeManifestIntegrations` (`@appstrate/core/dependencies`).

**Full detail** (runtime spawn, MITM, niveau-2 scope phases, remote HTTP): `docs/architecture/INTEGRATIONS_RUNTIME.md`. AFPS wire spec (canonical): <https://github.com/afps-spec/afps-spec/blob/main/spec.md>.

### Agent runtime — tool sources and the sandbox

**`docs/architecture/SIDECAR.md` owns the sidecar surface** — its routes, the auth token, the workspace gateway, the SSRF tiers and the egress detail all live there. Do not re-describe them here; a second copy drifts. The shape, so you can recognise it:

- The loop's tools are one tool source per integration bound to the run (`services/run-loop/tool-sources/`): `@appstrate/platform` (the run MCP server, `services/run-tools-mcp.ts`), `{ns}__api_call` (+ `{ns}__api_upload` when the run has a workspace) through the credential proxy core, a remote MCP server through the same core, and a local integration through the sandbox's sidecar
- The sidecar serves local runners only: `/mcp` (Streamable HTTP, stateless JSON-RPC) for their tools, `GET /integrations` for their readiness, `POST /calls/flush`, the workspace gateway (`/workspace/file`, `/workspace/list`) and `/health`; a connect run's sidecar serves `/health` and `/connect/result`
- Every route except `/health` requires the per-sandbox `x-appstrate-sidecar-auth` token, which only the platform holds; deny-by-default middleware in `sandbox/sidecar/app.ts`

### Docker Integration

- A sandbox is started per run that carries a local integration; the Docker backend's `initialize()` pre-pulls `SIDECAR_IMAGE` and `RUNNER_IMAGE_PI` off the first run's path
- Credential isolation: the model never holds a credential; the platform injects them for `api_call` and remote MCP, the sidecar for a local runner

### Memory model — `note` / `pin` / `recall_memory`

- Single `package_persistence` table with `(actor_type, actor_id)` scope (`member` / `end_user` / `shared`) and orthogonal `(key, pinned)` attributes
- Three quadrants: archive (key=null, pinned=false), pinned memo (key=null, pinned=true), pinned named slot (key=string, pinned=true)
- Write tools: `note(content, scope?)` and `pin(key, content, scope?)` are tools of the `@appstrate/platform` system integration, served by the run MCP server (`apps/api/src/services/run-tools-mcp.ts`), which writes at call time
- The finalize body (`RunResult`) carries no memories or pinned slots; `pin("checkpoint", …)` with an object content also writes `runs.checkpoint` at call time

### AFPS bundle runtime — `@appstrate/afps-runtime`

- Portable bundle runner (`packages/afps-runtime/`) drives the platform's run pipeline and ships a standalone `afps` CLI, which is **bundle tooling only**: `keygen` / `sign` / `verify` / `inspect` / `render` / `conformance` (`packages/afps-runtime/src/cli/index.ts`). It has no `run` and no `test` — live LLM execution is `appstrate run`, which bundles this runtime
- Multi-package `.afps-bundle` format with Merkle-root integrity (per-file RECORD SRI → per-package SRI → bundle-level SRI on canonical map)
- Endpoints: `GET /api/agents/:scope/:name/bundle` (export) + `POST /api/packages/import-bundle` (accepts `.afps-bundle`, `.afps` and `.zip`)
- Signature policy via `AFPS_SIGNATURE_POLICY` env (`off` | `warn` | `required`) and `AFPS_TRUST_ROOT` allowlist

## Key Conventions & Gotchas

### Casing conventions (snake_case wire / camelCase TS internal)

Authoritative reference: **`docs/CASING_CONVENTIONS.md`**. TL;DR:

- **Wire JSON** (HTTP, AFPS manifests, OpenAPI, OAuth2 fields, SQL columns) → **snake_case**
- **Drizzle TS schema fields** → **camelCase** TS / **snake_case** SQL alias (`userId: text("user_id")`)
- **TS internal** (args, vars, React props, Zustand state) → **camelCase**
- **Universal DB-convention fields** (the EXACT list in `docs/CASING_CONVENTIONS.md` 4b — `id`, `userId`, `runId`, `createdAt`, `expiresAt`, `runNumber`, …; a name, never a `*Id` pattern) → **camelCase EVERYWHERE** (Drizzle, wire, OpenAPI, frontend)
- **Better Auth tables** → camelCase TS (HARD framework blocker)
- **Module hooks, logger fields, CloudEvents, webhook deliveries, BullMQ jobs, audit-log `after` payloads** → camelCase

When in doubt: wire = snake_case, internal = camelCase. Audit: `/audit-casing` (6 parallel agents, 100% compliance check).

**Package IDs in URL paths**: two shapes by rule — single package → `{scope}/{name}`, route referencing ≥2 packages → `{packageId}` (e.g. `/api/integrations/*`). Both resolve to the same `@scope/name` wire path. Always encode with `encodePackageIdPath` from `@appstrate/core/naming` — never `encodeURIComponent` on the whole id (it 404s the route regexes). Full rule: `docs/CASING_CONVENTIONS.md` → "Package identifiers in URL paths".

### Module System

Formalized system for optional features. Contract in `@appstrate/core/module` (published on npm) so external modules implement without depending on the API package. **Authoring guide + full lifecycle/permissions/hooks detail: `apps/api/src/modules/README.md`.**

Essentials:

- **Discovery**: loader resolves each `MODULES` specifier against `apps/api/src/modules/<id>/index.ts` first, then npm import. No registration table — drop a directory + add id to `MODULES`.
- **Lifecycle**: core migrations (incl. all module tables) → discover built-ins → topological sort by `manifest.dependencies` → aggregate permissions → `init()` (workers only — no migrations) → `createRouter()` → running → `shutdown()`. All declared modules required; any failure is fatal.
- **Modules own no tables**: a module is pure behavior — no module `schema.ts`, no per-module migration tree, no `__drizzle_migrations_<id>`. All OSS tables, including those a module reads/writes, live in the core schema (`packages/db/src/schema/`) and are created by the system migration pipeline at boot. **`apps/api/src/modules/README.md` § "Database ownership rules" owns this rule** — it states the four sub-rules (where a module's tables are defined, how Better Auth resolves them, why core never imports from a module, and the separate-journal escape hatch `@appstrate/module-billing` uses) next to the module contract they constrain, so that is the copy to read and to update.
- **Built-in dirs** (`apps/api/src/modules/`): `webhooks` (clean `onRunStatusChange` boundary; tables `webhooks`/`webhook_deliveries` in core schema), `oidc` (end-user OAuth 2.1 IdP — reference consumer of `authStrategies()` / `betterAuthPlugins()`; its OAuth/jwks tables live in core schema `schema/oidc.ts`), `core-providers` (openai/anthropic/openai-compatible model providers via `modelProviders()`, owns no tables), `mcp` (the platform REST API exposed as an inbound MCP server, one endpoint per org at `/api/mcp/o/:org` — reaching the caller's spaces, with the operation's space contract deciding its destination — or pinned to one space at `/api/mcp/o/:org/s/:space` (the only space pin: the endpoint reads no `X-Space-Id`), + RFC 9728 discovery; every operation of its catalog behind `invoke_operation`, with discovery in two tools shared by every kind the caller may act on (`operation`, `integration_tool`, `agent`, `skill`): `search` (keyword search, one section per kind) and `describe` (one kind, one id); plus `read` (an `appfile://` or `skill://` file), the `start_run` shortcut, the file/package/identity helpers and `call_integration_tool`, the one MCP path to the credential proxy outside a run (`/api/credential-proxy/proxy`, `/tools` and `/tools/call` are kept out of the catalog), which calls the caller's integration tools (`{ns}__api_call`, and a remote MCP server's typed `{ns}__{tool}`, found through `search`'s `integration_tool` kind); a root tool exists only where it does what `invoke_operation` cannot (relay a third-party tool result, launch a run and follow it, read bytes, import an archive), and neither the tool nor the kind is declared in a space whose admin closed direct connection access; declared per the caller's grants (the invoke, run, file-listing, package-import and connection tools appear only when the grants behind them hold; the read-only helpers are always declared), dispatched in-process through the app so RBAC is the REST pipeline's; keeps its RFC 8707 audience rows live off `onOrgCreate`/`onOrgDelete`, and writes a space's row when the AS is first asked for it, owns no tables), `firecracker` (OPT-IN — NOT in the `MODULES` default; contributes a single `firecracker` sandbox backend via `sandboxBackends()` (`RemoteFirecrackerSandboxBackend`) — an HTTP client to the `appstrate-runner` host daemon (`bun run firecracker:runner`) which embeds the `FirecrackerOrchestrator` engine, one microVM per sandbox; platform reads only `FIRECRACKER_RUNNER_URL`/`_TOKEN`, the host-side `FIRECRACKER_*` vars are daemon-only, no tables/routes; see `docs/architecture/FIRECRACKER.md`).
- **Workspace modules** (`packages/module-*`, not built-in dirs): `@appstrate/module-chat` (the one of them in the `MODULES` default — the dashboard's chat surface), `@appstrate/module-codex` + `@appstrate/module-claude-code` (OPT-IN — NOT in the `MODULES` default; subscription grey-zone — both are agent-run **executable** on the single Pi engine, the subscription token resolved in the platform process and never handed to a sandbox, see `docs/architecture/SUBSCRIPTION_COMPLIANCE.md`), `@appstrate/module-observability` (OPT-IN — OpenTelemetry provider for the core telemetry façade `@appstrate/core/telemetry`; see `docs/architecture/OBSERVABILITY.md`) and `@appstrate/module-billing` (OPT-IN — Stripe billing, credit quotas, usage metering; the one module with a migration tree of its own — its `ee_*` tables live in the platform database under the journal `drizzle.ee_migrations`; see `packages/module-billing/README.md`) are resolved through `workspace:*`.

- **Hooks vs Events**: a hook's dispatch mode is fixed by the contract **per hook name**, not by the call site — `packages/core/src/module.ts` splits the map in two and the platform's two dispatchers each accept only their own half. `callHook` runs `FirstMatchHooks` — `beforeUsage`, the admission gate over metered LLM usage on a surface (`run` | `chat`), and `conversationAccess`, whether a user may read a conversation's transcript; the first module providing one answers and the rest are never consulted. `callAllHooks` runs `BroadcastHooks` — `beforeSignup`/`afterSignup`, called on **every** module in load order with errors **propagating**, so a throwing `beforeSignup` aborts user creation. Events (`emitEvent`) broadcast as well but are side-effect only (`onRunStatusChange`/`onRunConnectionMissing`/`onOrgCreate`/`onOrgDelete`/`onOrgMemberRemove`/`onCredentialNeedsReconnection`) and a throwing handler is **isolated** — that isolation is the whole difference from a broadcast hook. Platform calls by name, never by module ID.
- **Permissions**: RBAC co-owned by core + modules. Core catalog in `@appstrate/core/permissions`; role-grant matrix in `apps/api/src/lib/permissions.ts`. Modules extend via declaration merging on `ModuleResources` + `permissionsContribution()`. All three guards (`requirePermission`, `requireCorePermission`, `requireModulePermission`) delegate to `makePermissionGuard` in core.
- **Disabling = zero footprint**: remove from `MODULES` → not imported/initialized; no tables/routes/middleware/flags/RBAC. Scheduling + provider management deliberately live in **core** (coupling with `runs` made module isolation cost more than it delivered).

### Progressive Infrastructure

Tiered model — every external dependency is optional with a built-in fallback. Adapters in `apps/api/src/infra/` with dynamic imports.

| Component                         | Fallback                        | Detail                                       | Tier |
| --------------------------------- | ------------------------------- | -------------------------------------------- | ---- |
| PostgreSQL (`DATABASE_URL`)       | PGlite (embedded WASM Postgres) | `./data/pglite/`                             | 1+   |
| Redis (`REDIS_URL`)               | In-memory adapters              | EventEmitter, Map, local queue               | 2+   |
| S3/MinIO (`S3_BUCKET`)            | Filesystem storage              | `./data/storage/`                            | 3    |
| Docker (`SANDBOX_ADAPTER=docker`) | No sandbox                      | Agents with a local source refused at launch | 3    |

Tier 0 (zero-install) requires only Bun.

### API Routes

- **OpenAPI specs** in `apps/api/src/openapi/` are the source of truth. Never quote an endpoint count from memory — `bun run verify:openapi` prints the live `Code ⊆ Spec` figure
- All route bodies validated with `parseBody(schema, body)` from `lib/errors.ts`
- Error responses follow RFC 9457 `application/problem+json`
- `Request-Id` (`req_` prefix) on all responses

### Backend Patterns

- Auth: cookie session + `X-Org-Id` / `X-Space-Id`, API key (`apst_*`) tried first — § "Stack — Critical Constraints" has the full rule
- Request pipeline: error handler -> Request-Id -> CORS -> health -> auth -> org context -> routes
- Route guards (`middleware/guards.ts`): `requireAgent()`, `requireActiveAgent()`, `requirePackageInOrg()`, `apiKeyOrgScopeGuard()`/`pinnedSpaceScopeGuard()`. RBAC is `requirePermission(resource, action)` (`middleware/require-permission.ts`) — there is **no** `requireAdmin()` / `requireOwner()`
- Rate limiting: Redis-backed, keyed by `method:path:identity`

### Frontend Patterns

- i18next: `fr` (default) + `en`. The namespace list lives in `apps/web/AGENTS.md` (first bullet) — it sits next to the `apps/web/src/locales/{lang}/` files it names, so it is the copy that gets updated when a namespace is added
- **Typed API client only** — `apps/web/src/api/client.ts`: `$api.useQuery("get", "/api/end-users", { params })` / `$api.useMutation(...)` (openapi-react-query) and raw `client.GET(...)` (openapi-fetch), typed against `api/schema.d.ts` (regenerate with `bun run generate:api`)
- React Query keys: typed-client hooks use `[method, path, init]` (org/space scope rides in `init`). The families of `apps/web/src/lib/query-keys.ts` (runs, schedules, packages, agents, persistence) have positional keys, so a run event can invalidate one organization's and one space's lists by prefix; the SSE sync writes into `["run", …]` alone.
- Feature gating: `useAppConfig()` reads `window.__APP_CONFIG__` (injected at serve time)
- Always use `<Modal>` from `components/modal.tsx` for dialogs

### Database

Core schema: `packages/db/src/schema/` (Drizzle, barrel via `schema/index.ts`) — includes the tables modules read/write (e.g. `schema/oidc.ts`, `schema/webhooks.ts`). Modules own no separate schema, no migrations, no `schema.ts` of their own. Key headless tables: `spaces` (`spc_`), `endUsers` (`eu_`), `spacePackages`.

- **No RLS** — all queries filter by `orgId` at the application level (+ `spaceId` for space-scoped resources)
- Table counts drift — derive them, don't quote them: `grep -c "= pgTable(" packages/db/src/schema/*.ts`
- Migrations are **applied automatically at boot** (PGlite + PostgreSQL) unless `MIGRATIONS_ON_BOOT=verify` (PostgreSQL only; `deploy/` sets it): the platform then verifies its core journal and refuses to start while a core migration is pending. When enabled, `@appstrate/module-billing` still migrates its separate journal during module initialization; `bun run db:migrate` is a manual escape hatch, not part of the normal loop. Adding one: § "Development Workflow" below, and § "Migrations" for the `db:generate` TTY/index-collision trap
- Service layer: function-based (no classes), `apps/api/src/services/state/` (runs, notifications, package-persistence) is the central data-access layer

## Development Workflow

- **New API route**: route file in `routes/` + OpenAPI path file in `openapi/paths/` + wire in `index.ts`. Run `bun run verify:openapi`, then `bun run generate:api` to refresh the SPA's generated types (`verify:api-types` in `check` fails otherwise). Every 2xx JSON response must declare a schema (verify-openapi step 6).
- **DB migration (core)**: edit the domain file under `packages/db/src/schema/<domain>.ts` (the barrel is `packages/db/src/schema/index.ts` — nothing is defined there) → `bun run db:generate` (needs `DATABASE_URL` for drizzle-kit — read § Migrations below before running it, it has a TTY and an index-collision trap). Applied automatically at boot (PGlite + PostgreSQL).
- **Module tables**: there are none separately — a module's tables live in the core schema (`packages/db/src/schema/<domain>.ts`) and migrate with core. No per-module migration step. The one exception is `packages/module-billing`, which keeps a drizzle tree of its OWN and self-migrates its own `ee_*` tables into the platform database at `init()`, under its own journal `drizzle.ee_migrations` — the platform's `drizzle.__drizzle_migrations` is untouched. That is the exception of `apps/api/src/modules/README.md` § "Database ownership rules" (rule 4).
- **Quality gate**: `bun run check` — see § "Quality Gate — and the signals it lies with" below for the task list and the steps that lie.
- **Dead code**: `verify:dead-code` runs knip over every workspace and fails on an exported symbol
  with no reader, a file nothing reaches, or a declared dependency nothing imports. oxlint's
  `no-unused-vars` cannot see any of that — it only sees locals. Config and the reasoning behind
  every entry/ignore: `knip.config.ts`. An entry must say _what reaches the file_; an ignore must
  say _why the finding cannot be acted on_. Never un-export a symbol to quiet this gate — dead code
  is deleted, not hidden. The one exception is the fix itself: a value (`const`, function, class)
  that no other file reads and that is read only inside its own file loses its `export`. A `type`
  or `interface` that is the shape of another export of that file stays exported. Add an
  `ignore*` only where knip is structurally blind or the code is vendored in whole, with the
  justification `knip.config.ts` demands at the call site — never to make a finding go away. What
  is out of scope, what knip derives on its own, and the ~161-finding false red the rule came out
  of: `docs/QUALITY_GATE.md`.
- **Tests**: `bun test` from root runs all packages in one process; `bun run test:tier0` and `bun run test:tier3` run them over several. See **Testing** below.

### Migrations

`bun run db:generate` needs a TTY and collides on index numbers when two
branches both add the next one. Hand-write the `.sql`, the `meta/_journal.json`
entry and the `meta/NNNN_snapshot.json`, then prove the snapshot rather than
trusting it: copy it aside and run `bunx drizzle-kit generate` — a correct
snapshot yields `No schema changes, nothing to migrate`. Tier-0 tests replay the
whole chain from `0000` under PGlite, so a malformed migration fails there
loudly.

A migration that changes the schema also regenerates **`packages/db/schema-catalog.txt`** — the
fingerprint of what the chain builds (columns, indexes, constraints, enum labels, and the triggers
migrations install: every non-internal trigger of `public`, outside the `ee_*` tables, whose
function is not one of the `notify_*` functions the platform installs at boot; the query is
`scripts/schema-catalog.sql`). Migrate an EMPTY Postgres 16 database with
`bun packages/db/src/migrate.ts`, then `bun run verify:schema-catalog --write` against it, and commit
the file; the `schema-catalog` job in `check.yml` fails until you do. It is not in `bun run check`
because it needs a database. Its point is outside CI: the same query run on production and diffed
against this file is how a long-lived database's drift from the chain shows up (#1507, release
runbook Phase 2a).

## Quality Gate — and the signals it lies with

`bun run check` is the gate. It is honest in CI and in a plain clone; several of
its steps report false green or false red locally, and each one below has cost
real time. Establish which you are looking at BEFORE changing code.

The tasks, in the order `package.json` lists them — **23 task names** in one turbo invocation, and
this is the copy kept in step with it: `turbo typecheck lint format:check` plus
`verify:openapi`, `verify:api-types`, `verify:type-coverage`, `verify:compose-defaults`,
`verify:release-version`, `verify:env-docs`, `verify:docs`, `verify:workflows`, `detect:breaking`,
`build:system-packages:check`, `lint:manifest-casing`, `conformance:check`,
`verify:module-isolation`, `verify:module-sql-boundary`, `verify:license-headers`,
`typecheck:scripts`, `verify:module-contract`, `verify:dead-code`, `verify:no-migration-dml`,
`verify:overrides`.
turbo fans those out to **42** actual tasks (`typecheck` alone runs in 21 workspaces) — count them
with `bunx turbo run <the 23 names> --dry=json`, never by reading this line.
There is no `turbo check` task — the root script drives turbo directly.

Three steps surprise people. `verify:release-version` fails when the `${APPSTRATE_VERSION:-…}`
fallback baked into the shipped compose files falls behind the newest `v*` tag, `verify:env-docs`
fails when `docs/ENV.md` drifts from the `@appstrate/env` schema or `.env.example`, and
`verify:docs` fails when a change to the code makes a Markdown file wrong: a file it names that
moved, an endpoint the spec no longer has, a refusal code the errors page lacks
(`scripts/verify-docs.ts`). Correct the document — do not "fix" any of them by editing the gate.

`verify:workflows` is the narrowest: `actionlint` over `.github/workflows`, the
one language in this repo no other task reads. It downloads a version-pinned,
SHA-256-verified binary on first run and caches it under `node_modules/.cache` — the npm package
named `actionlint` is an unrelated abandoned wasm build, not the linter. Its `shellcheck` and
`pyflakes` integrations are switched OFF on purpose so the verdict cannot depend on what happens
to be installed on the host; `scripts/verify-workflows.ts` states the full reasoning.
`verify:module-sql-boundary` is what enforces "a module never joins across the module boundary"
(`apps/api/src/modules/README.md` rule 4): `@appstrate/module-billing` keeps its tables in the PLATFORM
database, so a `SELECT … FROM organizations` written there compiles and runs. The gate refuses any
import of the platform's drizzle schema from a module that owns a migration journal, and any table
named in that module's raw SQL that its own drizzle snapshot does not declare.

**`verify:dead-code` (knip)** gives a large false red after one careless edit to `knip.config.ts`:
declaring `entry` for a workspace **replaces** knip's filename defaults, so a workspace that declares
one must carry every `exports` target, every `bin` target, and `main`/`module` if present —
`manifestEntries(workspace)` derives that half; call it, never transcribe its output. The full
forensics (what each knip version does and does not derive, which hypotheses were measured and
refuted, and the two shapes of `ignore*` that qualify) live in **`docs/QUALITY_GATE.md`**.

### Other false signals from the same chain

| signal                                                  | why it lies                                                                                            | what to do instead                                                |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------- |
| `turbo` prints `Cached: N` for `typecheck`              | nothing was re-checked                                                                                 | `bunx tsc --noEmit -p <pkg>/tsconfig.json`, per package, no turbo |
| `bunx turbo …` fails with `Could not resolve workspace` | it resolves a _global_ turbo, and rewrites `bun.lock` on the way                                       | `./node_modules/.bin/turbo`                                       |
| a backgrounded `cmd > log; echo $?` reports 0           | that is the exit code of `echo`                                                                        | read the `Tasks: N/M` line in the log, not the reported status    |
| `bun test` passes but types are broken                  | tests do not typecheck                                                                                 | re-run `tsc` after any mechanical rename                          |
| `codecov/patch` is red                                  | coverage arrives from two jobs; the status is computed after the first and recomputed after the second | wait for the `integration` upload before drawing any conclusion   |
| `codecov/patch` is red, the misses are comments         | a function a test loaded but never ran reports every line of its body, comments too, as missed         | read Codecov's per-line report first: `docs/QUALITY_GATE.md`      |
| a PR shows "no checks reported"                         | usually `mergeable: CONFLICTING`, not a slow CI                                                        | `gh pr view <n> --json mergeable,mergeStateStatus`                |

## Testing

The skill **`testing`** (`.claude/skills/testing/SKILL.md`) owns the full guide — tiers and the `bunfig.toml` preload, module auto-discovery, directory layout, the conventions table, DB isolation and cleanup. What follows is the short form: the commands, the helpers, and the rules that get broken most.

### Running Tests

```sh
bun run test:tier0                # Full suite on PGlite, over several processes (no Docker)
bun run test:tier3                # Full suite on PostgreSQL/Redis/MinIO, over several processes
bun test                          # Full suite, one process; Docker tests skip unless TEST_DOCKER=1
bun test apps/api/test/unit/      # API unit tests only (fast, no DB)
bun test apps/api/test/           # API unit + integration
bun test sandbox/                 # Sidecar tests
bun test packages/core/           # Core library tests (no DB)
bun test packages/afps-runtime/   # AFPS bundle runtime tests
```

**Locally, run only the tests your change touches** — the test files you edited plus the ones covering the code you changed (`bun test <file-or-dir>`). When you do want the whole suite locally, use `bun run test:tier0` (`scripts/run-tests.ts`): it splits the files across processes, each on its own throwaway PGlite, so it neither shares a database with other sessions nor runs on one core — a plain full `bun test` does both. `bun run test:tier3 [path]` is the same runner on real services, which it starts for the run and removes at the end; use it instead of `bun test` for a tier-3 run while another session is testing. CI (`.github/workflows/test.yml`) runs every tier on each PR against the merge with `main`. `bun run check` runs no tests at all.

### Test Conventions

**`.claude/skills/testing/SKILL.md` owns the conventions table** — framework,
`it()` vs `test()`, file naming, DB isolation and cleanup, `app.request()` vs
`Bun.serve()`, real-auth sign-up, and the `mock.module()` ban with the injection
patterns that replace it. It also owns the tier/preload wiring those rules
depend on, which is why it is the copy that stays right. Read it before writing
a test; the two rules worth carrying in your head are `bun:test` with `it()`
(never vitest/jest, never `test()`), and **no `mock.module()`** — use dependency
injection.

### Test Helpers (`apps/api/test/helpers/`)

| Helper          | Purpose                                                      |
| --------------- | ------------------------------------------------------------ |
| `app.ts`        | `getTestApp()` -- full Hono app replica (no boot/Docker)     |
| `auth.ts`       | `createTestUser()`, `createTestOrg()`, `createTestContext()` |
| `db.ts`         | `truncateAll()` -- DELETE FROM all tables in FK-safe order   |
| `seed.ts`       | 15+ factories: `seedPackage()`, `seedRun()`, etc.            |
| `assertions.ts` | `assertDbHas()`, `assertDbMissing()`, `assertDbCount()`      |
| `redis.ts`      | `flushRedis()`, `closeRedis()`                               |

### Writing a New Test

```typescript
// Unit test (no DB)
import { describe, it, expect } from "bun:test";
import { myFunction } from "../../src/services/my-service.ts";

describe("myFunction", () => {
  it("returns expected result", () => {
    expect(myFunction("input")).toBe("expected");
  });
});
```

```typescript
// Integration test (real DB + HTTP)
import { describe, it, expect, beforeEach } from "bun:test";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext, authHeaders, type TestContext } from "../../helpers/auth.ts";

const app = getTestApp();

describe("GET /api/agents", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "testorg" });
  });

  it("returns 200 with data", async () => {
    const res = await app.request("/api/agents", {
      headers: authHeaders(ctx),
    });
    expect(res.status).toBe(200);
  });
});
```

### Mocking Policy — No `mock.module()`

**Never use `mock.module()`.** It replaces the entire module globally and permanently within a test run, breaking other tests importing the same barrel. (Source of 37 hard-to-diagnose failures.) Use dependency injection instead — see the `testing` skill.

## Environment Variables

`getEnv()` from `@appstrate/env` (Zod-validated, cached, fail-fast at boot) is authoritative. **Full table: `docs/ENV.md`.**

**Do not copy the full env table into this file.** Every hand-maintained copy of the env contract in
this repo has drifted from the schema; the generator is authoritative and cheap to read:

| Source                      | What it is                                                                                                                                        |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/env/src/index.ts` | **Authoritative** — the Zod schema. Names, defaults, refinements, required-ness. Wins on any conflict.                                            |
| `docs/ENV.md`               | Prose reference — one row per var, plus the handful of sidecar/module vars read straight from `process.env` and therefore absent from the schema. |
| `.env.example`              | Operator contract — dev-ready values, commented by default.                                                                                       |

Required vars (boot fails without them):

| Variable                    | Notes                                                                           |
| --------------------------- | ------------------------------------------------------------------------------- |
| `BETTER_AUTH_SECRET`        | Signs until `BETTER_AUTH_SECRETS` is set; then decrypts pre-keyring data        |
| `CONNECTION_ENCRYPTION_KEY` | 32 bytes base64. Primary key for new credential ciphertexts (v1 envelope)       |
| `UPLOAD_SIGNING_SECRET`     | HMAC secret for FS upload-sink tokens (≥16 chars), rotates independently        |
| `RUN_TOKEN_SECRET`          | HMAC secret for run bearer tokens (≥16 chars), rotates independently            |
| `CONNECT_SESSION_SECRET`    | HMAC secret for hosted-connect-portal tokens (≥16 chars), rotates independently |

Everything else has a schema default. To list the current key set:

```sh
grep -oE '^    [A-Z][A-Z0-9_]*:' packages/env/src/index.ts | tr -d ' :' | sort
```

Most-touched optional vars: `MODULES` (a fixed default set — neither all the OSS modules nor none of them, so read its `.default(...)`; `firecracker`, `@appstrate/module-observability`, `@appstrate/module-billing` and the two subscription modules sit outside it), `DATABASE_URL`, `REDIS_URL`, `S3_BUCKET`, `SANDBOX_ADAPTER` (no default: unset, the instance has no sandbox and runs only agents with no local source; `docker`, or `firecracker` with its module), `APP_URL`, `TRUSTED_ORIGINS`, `TRUST_PROXY`. See `docs/ENV.md` for every documented var with defaults and full notes — most of them the `@appstrate/env` Zod schema's key set, the rest read straight from `process.env` by modules or the sidecar. **Nothing recognises a renamed env var — not the platform, not the CLI.** An `.env` carrying a former spelling has that key stripped as unknown and the setting falls back to its default, silently; correcting it is an operator task announced in the release notes. Do not add a rename table anywhere, the installer included (`docs/NO_TRANSITIONAL_CODE.md` §4). `bun run verify:env-docs` (in `bun run check`) holds the documented table complete against both the schema and `.env.example` and prints the counts — read its success line, not this sentence.

`MODULES` is the var most often mis-quoted from memory — read its `.default(...)` in the schema
rather than any doc, this one included.

## Agent & Extension Gotchas

- **Reference manifest**: the system package `.afps` archives in `system-packages/`. Validation: `services/schema.ts`.
- **JSON Schema `required`**: top-level `required: ["field1"]` array — NOT `required: true` on properties.
- **Schema wrapper convention**: input/output use an AFPS wrapper — NOT raw JSON Schema. Structure: `{ schema: JSONSchemaObject, file_constraints?, ui_hints?, property_order? }` (snake_case, AFPS §3.4). `schema` member MUST be pure JSON Schema 2020-12. File fields: `{ type: "string", format: "uri", contentMediaType: "..." }` (single) or array of same (multiple) — NEVER `type: "file"`. Detect via `isFileField()` / `isMultipleFileField()` from `@appstrate/core/form`.
- **Extension import**: `@earendil-works/pi-coding-agent` (NOT `pi-agent`).
- **Extension `execute` signature**: `(_toolCallId, params, signal)` — `params` is the **second** arg.
- **Extension return type**: `{ content: [{ type: "text", text: "..." }] }` — NOT a plain string.
- **Extension failure**: a failed extension call is flagged by a throw (message only) or by a returned `isError: true` (`executePreparedToolCall` reads `result.isError === true`; the result keeps its `details`). Both land in `tool_execution_end.isError` and the transcript (`is_error` on the `tool_call_response` part). Runner tools return through `piToolResultOrThrow` (`@appstrate/runner-pi`), whose result type carries no `isError`, so it throws: only the message survives — a tool whose failures must keep `details` flags them from a `tool_result` handler instead.
- **Skills**: YAML frontmatter (`name`, `description`) in `SKILL.md`, parsed with the **`yaml` library at the same major Pi's skill loader uses** (`@earendil-works/pi-coding-agent`) so the gate and the consumer never disagree. Both fields are REQUIRED on every path that WRITES skill content (editor create/save, publish, restore, ZIP/GitHub import, bundle/MCP import — ROOT package only) via `checkSkillMarkdown` (`@appstrate/afps-shared/companion-files`), wired once as `validateContent` on `CONFIG_BY_TYPE` and applied through `assertContentConforms` / `assertArchiveContentConforms` (`services/package-items/config.ts`): `name` is the bare [Agent Skills](https://agentskills.io/specification) slug (1-64 code points of lowercase `a-z`/`0-9`/`-`, no leading, trailing or doubled hyphen) written INLINE on one line, a DIFFERENT namespace from the `@scope/name` package id; `description` non-empty, ≤1024 code points; a leading BOM is refused — Pi strips one from 0.85 on, but a minted version is immutable and must load on every runtime image the platform ships, including the 0.84.x ones that read no frontmatter behind a BOM — so write paths starting from BYTES decode via `decodeSkillMarkdown`. READING stays lenient — `checkCompanionFiles` (the loader) still asks only for an inline `name`, because published bundles are immutable and a run must not fail on a skill nobody can fix; the gate must therefore accept a SUBSET of what the loader accepts, and `packages/runner-pi/test/skill-frontmatter-parity.test.ts` runs the real Pi loader to keep the asymmetry one-directional. Every platform run reads a skill's files with `read_resource` (`skill://…`, `services/run-loop/bundle-resources.ts`); a run whose sandbox gives it a workspace also has them at `.pi/skills/{id}/`, where the skill's scripts run (`PI_SKILLS_DIR`, `@appstrate/afps-runtime/bundle`). The system prompt holds the whole `SKILL.md` of each skill the agent declares and announces the others by name and description (`skillsFromBundle`, `@appstrate/afps-runtime/bundle`): those marked `on_demand` in `skills_configuration`, and those only another skill depends on. Pi loads no skill itself (`noSkills`), and the `appstrate run` CLI follows the same rule, its skills being files under `.pi/skills/`.
- **Integration docs**: an integration is a bundle member at the version the run froze (`runs.resolved_integration_versions`; one missing from the freeze is skipped), never written to a workspace: every run, the `appstrate run` CLI included, reads its `INTEGRATION.md` with `read_resource` (`integration://…`, `readBundleResource`). The prompt never inlines `INTEGRATION.md`: an `<available_integrations>` catalog (`renderPlatformPrompt`) lists name, description and the URI as `<location>`, and the agent reads it before its first call to that integration's tools.
- **Deliverables**: `publish_file` is declared on every platform run. It takes `content` + `name` (UTF-8 text, at most 1 MiB, the media type from the name) and, only when the run has a workspace, a workspace `path` instead; exactly one of the two. A run with a workspace also has everything it writes under `./outputs/` published when it ends (`run-loop/run-file-publisher.ts`); for a workspace shared by a run tree, see `docs/architecture/FILES.md`. The prompt states one rule in every form: what the agent writes itself is published with `publish_file`, what code produces goes under `./outputs/` (named only when there is a workspace).
- **Launch instant**: the task message, never the system prompt (kept byte-identical across runs for caching), states what changes from one run to the next: the run's `runs.started_at` in UTC, its time budget, its folder in a shared workspace (`## Launch`, `renderPlatformPrompt`).
- **Integration manifests** follow the same write-strict / read-lenient split: `checkManifest` on `CONFIG_BY_TYPE` (`findNonSnakeCaseIdentityClaimKeys`, `@appstrate/core/integration`) refuses a non-snake_case `identity_claims` key or `connect.login.identity_outputs` entry on those write paths — fork included, since a fork mints a draft a connect reads until a version is published — never in `integrationManifestSchema`, so a published manifest predating the rule still loads. The second write-path rule, `findUnboundedInjectedCredentials`, refuses an auth whose credential the proxy injects over HTTP while it sets `allow_all_uris: true`, declares no `authorized_uris`, or lists an `authorized_uris` entry whose host the caller picks; the proxies refuse the same calls at run time (`credentialUrlPolicy`). The third, `findUnevaluableExpressions`, refuses every template or runtime expression the platform cannot evaluate (any `{$…}` but `{$credential.<field>}` or a declared `{$variable.<name>}` in a delivery template or in `authorized_uris`, `{$…}` in a login request, an unsupported login response expression, a `connect.login` form outside the AFPS §7.7 evaluation profile, as `loginBlockIssues` states it); rendering and the login engine refuse the same at run time. The fourth, `findInvalidScopeTokens`, refuses a scope that is not one RFC 6749 §3.3 `scope-token` (`scopeTokenSchema`, the validator the connect kickoffs apply to their `scopes`) in `auths.*.required_scopes`, `scope_catalog` values and `tools_policy.*.required_scopes`. The fifth, `findCleartextInjectedCredentials`, refuses a plain `http://` `authorized_uris` entry on an auth whose credential the proxy injects over HTTP, unless its host is one the operator listed in `EGRESS_ALLOW_INTERNAL_HOSTS`; it has no run-time twin. The sixth, `findUnexposedDefaultTools`, refuses a `default_tools` name the platform judges unexposed — for every source one `hidden_tools` lists, a connect tool's or the upload companion of a hidden `api_call`, for a `none` source whose `_meta` keys are all `dev.appstrate/` ones a name outside the manifest's catalog (`integrationManifestSchema` applies that case too), for a `remote` source that declares a `tools_policy` a name outside the catalog that table makes (stricter than AFPS §7.8: it already bounds what an agent selects by name), for a `local` source a name outside its inline `source.server.tools` catalog (synchronous, same function — the server payload is not read), at the doors that resolve it (create, draft save, import, a bundle's root package included, publish).
- **Egress proxy**: one instance route, `PROXY_URL` (`http://` only, blank = none); no organization, agent, schedule or run chooses another or skips it. What it governs and how it fails: `docs/architecture/SIDECAR.md` § "Upstream egress proxy".
- **Run size**: memory and CPU come from a size `s`/`m`/`l`/`xl` (`RUN_SIZES`, `@appstrate/db/schema`); allocations and the instance ceiling live in `services/run-limits.ts` (`PLATFORM_RUN_LIMITS.max_run_size`, default `m`). Stored per space on `space_packages.run_size`, a NULL inheriting the organization's level (`PATCH /api/org-packages/{scope}/{name}/settings`, see `docs/architecture/SPACES.md`), else the default `m`, held under the ceiling. Doors: `GET/PUT /api/agents/{scope}/{name}/run-size` and `run_size` on the placement `PATCH /api/spaces/{id}/packages/{scope}/{name}`. A stored size above a lowered ceiling runs at the ceiling. The agent manifest carries no resource request.
- **Space-scoped input defaults**: an agent's stored input values and its per-field locks live together in one jsonb column, `space_packages.input_settings` (`{ values, locked }`), per-space, each value field falling back to the organization's level (`PATCH /api/org-packages/{scope}/{name}/settings`, see `docs/architecture/SPACES.md`). The space's pair is written only by `PUT /api/agents/{scope}/{name}/input-settings` (on the wire `{ values, locked_fields }`). `package_persistence` (memory archive + pinned slots) also space-scoped, row-partitioned by `(actor_type, actor_id)` (members + end-users never read each other's state).
- **Run lifecycle**: `pending` → `running` → `success` | `failed` | `timeout` | `cancelled`. Transitions via `updateRun()` in `services/state/runs.ts`. `pg_notify` on every change → SSE. Concurrent runs per agent supported (`run-tracker.ts`). A hosted run launches child runs with `start_run` (`runs.origin_run_id` its parent, `runs.root_run_id` its tree's root), is told when one it did not wait for ends, and stays `running` until none of its descendants runs, its run slot given back meanwhile. A child works in its parent's sandbox unless launched with `workspace: "separate"`; the run that started a sandbox alone stops it: `docs/architecture/RUN_TREES.md`.
- **Enriched run responses**: `listRunsWithFilter`/`getRunFull` LEFT JOIN to add `user_name`, `end_user_name`, `api_key_name`, `schedule_name`. `EnrichedRun` (`@appstrate/shared-types`) is `RunWireDto` plus these. Frontend reads names directly — no separate lookups.
- **Run trigger tracking**: `runs.apiKeyId` (FK → `api_keys.id`, ON DELETE SET NULL) records triggering key. With `userId`/`endUserId`/`scheduleId` → full trigger attribution.

## Operational Notes & Known Limitations

- **Run launch is not a streaming call** (limitation): `POST /api/agents/{scope}/{name}/run` (singular — `/runs` is the GET list) returns `201` with the **full run resource** (same shape as `GET /api/runs/{id}`) — not `202`, and there is no `runId` alias. Progress streams separately via the realtime SSE endpoint; no `stream` field exists in the launch body. Waiting for a terminal status is a separate, supported step, in two forms: `GET /api/runs/{id}?wait=<seconds|true>` long-polls server-side (`services/run-wait.ts`, capped at `MAX_WAIT_SECONDS` = 55 s, below the usual 60 s proxy idle timeout, and degrading to no-wait past the per-identity waiter cap), and the MCP module's `start_run` tool launches a run and waits for it in one call, within its `wait` argument (50 s when omitted, `0` to return right after the launch, clamped to 30 min, chaining reads of at most 55 s; `done:false` + run `id` when the wait ends first, resumed with `getRun`; a client that declares MCP tasks gets a task to poll instead of waiting, unless `wait` is `0`).
- **Scheduler** (operational): Redis/BullMQ, distributed exactly-once, worker `{ concurrency: 10, limiter: { max: 30, duration: 60_000 } }` — a global abuse backstop, not a serialization mechanism (`services/scheduler.ts`). Synced from `package_schedules` table at boot.
- **Orphan cleanup** (operational): on startup, orphaned runs (`running`/`pending`) that no live instance heartbeats have their sandbox stopped and are finalised `failed` with `PLATFORM_STOPPED_RUN_ERROR` (`services/run-loop/platform-stop.ts`) — the error a stopping process also sets, after its 30 s wait, on the runs it still hosts or queues, before it stops the sandbox backend; then the backend's `cleanupOrphans()` reclaims what is provably finished (on Docker, `cleanupOrphanedContainers()` in `docker.ts`, over the `appstrate.managed=true` label), and the sandbox reconciler (`services/orchestrator/sandbox-reconciler.ts`) keeps stopping the sandbox of a run recorded as finished. Boot is split by capacity (`bootServing` / `bootRunCapacity` / `bootHousekeeping`, `lib/boot.ts`): runs are refused with `503 run_capacity_starting` (`assertRunCapacityReady`, in `prepareAndExecuteRun`, `triggerInlineRun` and the connect-run executor) until the orphan pass and the first runtime initialisation finish; the rest of the API serves meanwhile.

## Agent skills

Writing language: English (specs, tickets, glossary, research notes).

The skills named here and in `docs/agents/` are read from the maintainers' skill packs
(`tractr-spec-conventions`, `tractr-dev-agents-conventions`). `triage` and
`improve-codebase-architecture` are not carried. Outside contributors can ignore this block.

### Issue tracker

Issues and specs live as GitHub issues of `appstrate/appstrate`. See `docs/agents/issue-tracker.md`.

### Domain docs

Single-context: one `GLOSSARY.md` at the repo root, created when the first term is settled.
No ADRs. See `docs/agents/domain.md`.
