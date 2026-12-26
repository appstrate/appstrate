---
name: testing
description: How to run and write tests in the Appstrate monorepo — bun:test commands and tiers (Docker services, DinD opt-in via TEST_DOCKER=1, Tier-0 PGlite path), the bunfig.toml preload that auto-discovers built-in and workspace modules, test directory layout, naming and isolation conventions, the zero-footprint invariant, and the test helpers (getTestApp, authHeaders, truncateAll, seed factories, SSE and OAuth mocks). Use when running the suite, adding a test, adding a module's test wiring, or debugging test setup and DB isolation. The no-mock.module() rule lives in the root AGENTS.md and always applies.
---

# Testing

The suite runs on `bun:test`, in one of two tiers. **Tier 0** uses PGlite and in-memory infra, with no Docker. **Tier 3**, the default, uses real PostgreSQL, Redis, MinIO and Docker-in-Docker, started for you.

```sh
bun run test:tier0                # Full suite on PGlite, split across processes — the fast local run
bun run test:tier0 apps/api/test  # Same, filtered (a path substring, as `bun test` takes it)
bun run test:tier3                # Full suite on real services, split across processes
bun test                          # Full suite — core + every module, single process
bun test apps/api/test            # Core only
bun test apps/api/src/modules     # All built-in modules
bun run test:unit                 # API unit tests only
bun run test:e2e                  # Playwright e2e suite
bun run test:docker               # test:tier3 + the slow Docker-engine (DinD) tests (TEST_DOCKER=1)
cd apps/api/src/modules/webhooks && bun test   # Per-module (own bunfig.toml)
```

A root `bun test` starts the services unless `TEST_TIER=0` is set, unit tests included: the preload runs first.

DinD tests are skipped locally unless `TEST_DOCKER=1` (or `bun run test:docker`). They run when `CI=true` (GitHub Actions); a CI that sets `CI=1` must set `TEST_DOCKER=1` itself (`apps/api/test/helpers/tier.ts` warns).

## The split runner

`bun run test:tier0` and `bun run test:tier3` are `scripts/run-tests.ts`. It collects the test files git knows (tracked, plus untracked but not ignored), deals them to several `bun test` processes by measured duration, and prints each process's output then one summary.

| Flag                                      | Effect                                              |
| ----------------------------------------- | --------------------------------------------------- |
| `--shards=N` (or `APPSTRATE_TEST_SHARDS`) | Process count. `--shards=1` streams the output live |
| `--partition=I/K`                         | Only the I-th of K slices, one per CI machine       |
| `--path-ignore-patterns=GLOB`             | Excluded in addition to `bunfig.toml`'s list        |

**What isolates the processes.** In tier 0, each one gets its own PGlite directory, storage directory and in-memory infra. In tier 3 (`test/setup/services.ts`):

- the runner starts a stack for the run (compose project `appstrate-test-<pid>`, ports picked by Docker) and removes it at the end; a killed run's stack goes at the next run. Two runs at once share nothing;
- each process gets a database (a clone of one migrated template), a Redis server (`flushRedis()` is a FLUSHALL, and Pub/Sub ignores database indexes) and a bucket;
- a plain `bun test` uses the machine's one shared stack instead (compose project `setup`: PostgreSQL :5433, Redis :6380, MinIO :9012, DinD :2375) and drops its database on start. It refuses to start while another process is connected to that database: use `bun run test:tier3 <path>` then.

**Marked files.** A comment line at the top level of a test file constrains where the runner puts it.

| Marker                               | For                                 | Runs                                      |
| ------------------------------------ | ----------------------------------- | ----------------------------------------- |
| `// @run-tests exclusive — <reason>` | A file that rewrites tracked files  | In a process of its own, after the others |
| `// @run-tests docker — <reason>`    | A file that needs the Docker engine | In the one process that gets an engine    |

Every file gated by `describeRequiresDocker` or `TEST_DOCKER` must carry the `docker` marker (`scripts/test/run-tests.test.ts` checks it). Any other file finds no engine at `DOCKER_SOCKET` under the runner.

**Fixed cost per process.** The tier-0 preload seeds its PGlite directory from a cached dump of the migrated database (`journalDump` in `apps/api/test/helpers/journal.ts`), so only the first run after a migration change pays for the rebuild. A migration test that needs the journal replayed up to a tag takes `journalPGlite({ through })`, never `new PGlite()` plus a replay.

**Per-test timeout.**

- `scripts/run-tests.ts` and `.github/workflows/test.yml` pass `--timeout=15000` (10 s for `apps/cli`).
- A plain `bun test` runs under Bun's own 5 s; a test that needs more states its own.
- Only the command line holds for every file: bunfig has no timeout key (a `[test] timeout` is silently ignored), and `setDefaultTimeout()` in a preload holds for the first file only.

## What CI runs

`.github/workflows/test.yml`, on every pull request unless said otherwise:

| Job                   | What it runs                                                              | When                                                         |
| --------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Unit tests            | Everything except `**/test/integration/**` and `e2e/`, plus the CLI suite | Always (plus the public-origin and boot-gate regressions)    |
| Integration tests     | Every `test/integration/` directory                                       | `integration` label, or push to `main`                       |
| E2E tests             | Playwright, in 3 shards                                                   | Web, chat UI or spec changes, `e2e` label, or push to `main` |
| Runtime container e2e | `sandbox/sidecar/test/*.e2e.test.ts` against built images                 | `e2e` label, or push to `main`                               |
| Container health e2e  | The production image and compose, with and without `module-billing`       | Always                                                       |

A change covered only by integration tests needs the `integration` label: without it they first run on `main`.

## Configuration

The root `bunfig.toml` drives core tests; each module has its own, pointing at the same root preload. That preload (`test/setup/preload.ts`):

1. refuses a Bun that does not satisfy the root `engines.bun` (the version CI pins);
2. gets the services with a migrated database and sets the environment;
3. discovers built-in modules (`apps/api/src/modules/*/`) **and** workspace modules (`packages/module-*/src/`), and wires each one's files.

The wired files, all optional but the entry:

- `index.ts` → dynamic-imported, registered in `test-modules.ts` for `getTestApp()`
- `test/tables.ts` → `string[]` registered via `registerTruncationTables()`
- `test/requirements.ts` → `{ postgres?: boolean; env?: Record<string, string> }`. `env` is applied with `Object.assign` before the module entry is imported, so it OVERRIDES the ambient environment on purpose — the suite truncates and drops the tables it is pointed at, and a developer `.env` (Bun auto-loads it) may name a real database; `postgres: true` means the module is not imported, not initialized, and its own test files are not collected under `bun run test:tier0` (`scripts/run-tests.ts` derives the exclusion from the same file — see `test/setup/modules.ts`)

There is no per-module migration step: **modules own no tables**, so a module's tables are created by the core migration step above. `apps/api/src/modules/README.md` ("Database ownership rules") owns that rule and the reasoning behind it.

Adding a built-in module is mechanical: drop a directory with `index.ts` and `test/tables.ts`. No edits to core test infra.

**Zero-footprint invariant**: a core-only app has no module routes and no module permissions. `getTestApp()` with no argument mounts every discovered module; pass `{ modules: [] }` to assert the invariant, or an explicit list to mount only those.

## Conventions

| Convention    | Rule                                                                |
| ------------- | ------------------------------------------------------------------- |
| Framework     | `bun:test` — NOT vitest/jest                                        |
| Test function | `it()` — NOT `test()`                                               |
| Import        | `import { describe, it, expect, beforeEach, mock } from "bun:test"` |
| File naming   | `*.test.ts` — NOT `*.spec.ts`                                       |
| Isolation     | `beforeEach(async () => { await truncateAll(); })` for DB tests     |
| App testing   | `app.request()` via Hono — NOT `Bun.serve()`, no port binding       |
| Auth in tests | Real Better Auth sign-up → session cookie (not mock auth)           |
| DB cleanup    | `DELETE FROM` in FK-safe order (not `TRUNCATE` — avoids deadlocks)  |

**Temp files** go under `os.tmpdir()`: a preload (`ownTmpdir()`, `test/setup/temp-dirs.ts`) points it at one directory per process (`apst-<pid>`), removed after the last test file and swept by the next run when the process was killed. Bun reads `bunfig.toml` from the working directory only, so this holds from the repository root and the module directories (root preload) and from `apps/cli`, `packages/{core,afps-runtime,runner-pi}`, `sandbox`, `sandbox/sidecar` and `scripts/conformance` (light `test/setup/tmpdir-preload.ts`); elsewhere nothing redirects (`apps/api`, `packages/connect` and `packages/db` run from the root). Only a child started through `Bun.spawn` / `Bun.spawnSync` without an explicit `env` keeps the tmpdir bun started with; `node:child_process` and `Bun.$` children inherit the redirect.

Instead of `mock.module()` (banned, see root `AGENTS.md`), use dependency injection: optional `deps` parameter with production defaults, constructor injection, or function-parameter injection. For middleware that calls services (e.g. `requireAgent` → `getPackage`), use integration tests with real DB instead of mocking the service layer.

## Helpers (`apps/api/test/helpers/`)

| Helper                | Purpose                                                                                                                                           |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `app.ts`              | `getTestApp()` — full Hono replica (production middleware chain, no boot/Docker/scheduler)                                                        |
| `auth.ts`             | `createTestUser/Org/Context()`, `authHeaders()`, `orgOnlyHeaders()` — real Better Auth sign-up. `authHeaders()` auto-injects `X-Space-Id`         |
| `db.ts`               | `truncateAll()` — DELETE FROM all tables in FK-safe order                                                                                         |
| `seed.ts`             | Factories: `seedPackage()`, `seedSpacePackage()`, `seedRun()`, `seedApiKey()`, `seedSpace()`, `seedEndUser()`, … (space-scoped require `spaceId`) |
| `assertions.ts`       | `assertDbHas/Missing/Count()`, `getDbRow()`                                                                                                       |
| `redis.ts`            | `flushRedis()`, `closeRedis()`                                                                                                                    |
| `sse.ts`              | SSE stream parsing                                                                                                                                |
| `oauth-server.ts`     | Mock OAuth2 provider                                                                                                                              |
| `transcript-fault.ts` | `failTranscriptInsert()` / `clearTranscriptFault()` — trigger that fails `transcript_entries` INSERTs with a chosen SQLSTATE                      |
| `transcript.ts`       | `runTranscript()` / `runTranscriptRows()` — a run's stored transcript in append order; `warningSteps()` — its `warning` steps of one code         |
| `chat.ts`             | `seedChat()`, `useChatScript()` (`script(answer)`, `script.held()` until `open()`), `chatOf(ctx)` — a conversation sent and read over the API     |
| `message-fixtures.ts` | `seedConversation()`, `seedMessage()`, `seedLaunchedRun()`, `messageClaim()`, `said()` — a conversation's rows, without a model                   |
| `asking-runs.ts`      | `ASKING_LINES` — whom a run that asked waits for, one line per way it was launched: the table every test of that rule reads                       |
| `assistant.ts`        | `assistantOf()`, `writeSkill()`, `storedAgent()`, `chatHeaders()` / `runHeaders()` — a person's assistant and the credentials acting for them     |
| `scripted-model.ts`   | `scriptModel()` / `scriptProvider()`, `seedScriptedModel()`, `runEnded()` — in-process runs whose model answers from the test                     |
| `pg-locks.ts`         | `heldTransactions()`, `waitsOn()`, `quiet()` — two writers at once on a real PostgreSQL                                                           |
| `test-modules.ts`     | `withModules(modules, test)` — other modules for the time of one test                                                                             |

To write a new test, copy the nearest existing one in the matching directory (unit = pure, integration = `getTestApp()` + `truncateAll()` + `createTestContext()`).
