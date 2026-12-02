// SPDX-License-Identifier: Apache-2.0

/**
 * Test preload script — runs once before any test file.
 *
 * 1. Starts test containers (PostgreSQL + Redis + MinIO + DinD) if not already running
 * 2. Sets environment variables for the test database and Redis
 * 3. Runs the core Drizzle migrations — module tables live in the core schema. `module-billing` is
 *    the exception: it self-migrates its `ee_*` tables from `init()`, which phase 3 below runs.
 * 4. Registers the tables a module reads/writes for truncation
 *
 * Module discovery — two roots:
 *   - apps/api/src/modules/<name>/ (built-in modules, entry: index.ts)
 *   - packages/module-<name>/ (workspace-package modules, entry: src/index.ts)
 *
 * Each module directory contributes:
 *   - the entry file — default-exports an AppstrateModule (used by getTestApp)
 *   - test/tables.ts — default-exports a string[] of tables for truncateAll()
 *   - test/requirements.ts — what the module needs before it can be imported
 *     (see test/setup/modules.ts)
 *
 * All three are optional. Running core tests alone still picks up installed
 * modules because anything in either root is part of the repo — there is no
 * "module disabled" state in tests, unlike production (MODULES env var). The
 * one exception is a module whose requirements the current tier cannot meet.
 */
import { resolve, join, relative } from "path";
import { existsSync, mkdtempSync } from "fs";
import { tmpdir } from "os";
import type { AppstrateModule } from "@appstrate/core/module";
import {
  TEST_DB_NAME,
  TEST_DB_USER,
  TEST_MINIO_CONTAINER,
  TEST_POSTGRES_CONTAINER,
} from "./constants.ts";
import {
  discoverModules,
  loadModuleRequirements,
  skipsInTier,
  type DiscoveredModule,
} from "./modules.ts";
import { ownTmpdir } from "./temp-dirs.ts";
import rootPackage from "../../package.json";

// ─── Bun version ────────────────────────────────────────────
// The suite is only known to pass on the Bun the repo declares
// (`engines.bun`, the version CI and the Dockerfile pin). An older one fails
// in ways that name nothing — on 1.3.11 the `apps/web` tests stop resolving
// the `@/` alias — so it is refused here, by name.
if (!Bun.semver.satisfies(Bun.version, rootPackage.engines.bun)) {
  throw new Error(
    `Bun ${Bun.version} does not satisfy this repo's \`engines.bun\` ` +
      `(${rootPackage.engines.bun}). Run \`bun upgrade\`.`,
  );
}

// ─── Scratch directory ──────────────────────────────────────
// Every tier: `os.tmpdir()` resolves inside a directory this process owns, so
// what a test leaves there goes with the process. A child spawned through
// `Bun.spawn` without an explicit `env` keeps the tmpdir bun started with.
const removeTmpdir = ownTmpdir();

// ─── Tier selection ─────────────────────────────────────────
// tier0 (TEST_TIER=0): fast in-memory dev mode — PGlite (throwaway temp dir),
// in-memory infra adapters (no Redis), filesystem storage (no S3/MinIO), and
// no Docker/DinD. tier3 (default, CI): real PostgreSQL + Redis + MinIO + DinD
// via docker-compose, exactly as before.
const TIER0 = process.env.TEST_TIER === "0";

// ─── Docker Compose (idempotent — no-op if already running) ─────
// tier3 only — tier0 needs no external services.
if (!TIER0) {
  const composeFile = resolve(import.meta.dir, "docker-compose.test.yml");
  const compose = Bun.spawnSync(["docker", "compose", "-f", composeFile, "up", "-d", "--wait"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (compose.exitCode !== 0) {
    const stderr = compose.stderr.toString();
    throw new Error(`Docker Compose failed (exit ${compose.exitCode}): ${stderr}`);
  }
}

// ─── Environment ────────────────────────────────────────────
// Set test env vars BEFORE any module that calls getEnv() is imported.
// Bun preload runs before test files, so getEnv() will pick these up.

const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? "postgres://test:test@localhost:5433/appstrate_test";
const TEST_REDIS_URL = process.env.TEST_REDIS_URL ?? "redis://localhost:6380";

// Secrets + app config — required in every tier.
process.env.BETTER_AUTH_SECRET = "test-secret-at-least-32-chars-long-for-hmac";
process.env.UPLOAD_SIGNING_SECRET = "test-upload-signing-secret-at-least-16-chars";
process.env.RUN_TOKEN_SECRET = "test-run-token-secret-at-least-16-chars";
process.env.CONNECT_SESSION_SECRET = "test-connect-session-secret-at-least-16-chars";
process.env.CONNECTION_ENCRYPTION_KEY = Buffer.from("0123456789abcdef0123456789abcdef").toString(
  "base64",
); // 32 bytes
process.env.APP_URL = "http://localhost:3000";
// No extra trusted origin: APP_URL alone must carry the auth flows. Deleted
// rather than left alone so a developer `.env` (auto-loaded by Bun) cannot add one.
delete process.env.TRUSTED_ORIGINS;
process.env.LOG_LEVEL = "error"; // Suppress logs during tests
// Swap Better Auth's scrypt hasher (~35ms/hash) for a plain SHA-256 in tests —
// most tests sign up a real user per beforeEach, so scrypt dominates the run.
// Round-trip semantics are unchanged, so auth coverage is preserved. NEVER set
// in production.
process.env.AUTH_FAST_TEST_HASH = "1";
// Shrink the out-of-order event buffer flush window (prod default 5s). Tests
// that wait on a non-terminal event flush would otherwise pay up to 5s each;
// 50ms keeps ordering semantics intact while removing the dead wait.
process.env.REMOTE_RUN_BUFFER_FLUSH_MS = process.env.REMOTE_RUN_BUFFER_FLUSH_MS ?? "50";
// Shrink the run-wait fallback DB poll cadence (prod default 2s). Long-poll
// tests that flip a run mid-wait would otherwise pay up to 2s per wakeup when
// the NOTIFY path doesn't deliver; 50ms keeps the hold-then-release semantics
// intact while removing the dead wait.
process.env.RUN_WAIT_POLL_INTERVAL_MS = process.env.RUN_WAIT_POLL_INTERVAL_MS ?? "50";
// The OAuth egress + remote-integration SSRF guards now resolve DNS and fail
// closed. The integration suite points token/refresh endpoints at non-resolvable
// test hosts (`auth.example.test`) and real loopback `Bun.serve` instances
// (`127.0.0.1`/`localhost`), and the remote-spawn tests use `mcp.example.com` —
// all benign fixtures that the guard would (correctly, in prod) block. Reuse the
// operator internal-host allowlist to exempt exactly those fixture hosts for the
// test run; production leaves it unset so every host stays guarded. NEVER set
// these hosts in production.
process.env.EGRESS_ALLOW_INTERNAL_HOSTS =
  process.env.EGRESS_ALLOW_INTERNAL_HOSTS ??
  "auth.example.test,127.0.0.1,localhost,mcp.example.com,api.openai.test,api.anthropic.test,api.mistral.test,api.example.com,intranet.corp,mcp-norefresh.example,mcp-refresh.example";

if (TIER0) {
  // tier0: clear DATABASE_URL / REDIS_URL / S3_* (Bun auto-loads them from the
  // dev .env) so the platform picks PGlite + in-memory infra + filesystem
  // storage. PGlite runs against a throwaway temp directory wiped on exit.
  delete process.env.DATABASE_URL;
  delete process.env.REDIS_URL;
  delete process.env.S3_BUCKET;
  delete process.env.S3_REGION;
  delete process.env.S3_ENDPOINT;
  delete process.env.S3_PUBLIC_ENDPOINT;
  delete process.env.AWS_ACCESS_KEY_ID;
  delete process.env.AWS_SECRET_ACCESS_KEY;
  process.env.PGLITE_DATA_DIR = mkdtempSync(join(tmpdir(), "pglite-"));
  process.env.FS_STORAGE_PATH = mkdtempSync(join(tmpdir(), "storage-"));
} else {
  // tier3: real external services from docker-compose.test.yml.
  process.env.DATABASE_URL = TEST_DATABASE_URL;
  process.env.REDIS_URL = TEST_REDIS_URL;
  process.env.S3_BUCKET = "test-bucket";
  process.env.S3_REGION = "us-east-1";
  // Port 9012 mirrors the MinIO host-port mapping in docker-compose.test.yml
  // (kept off 9000/9002 to avoid colliding with other dev servers on the host).
  process.env.S3_ENDPOINT = "http://localhost:9012";
  process.env.AWS_ACCESS_KEY_ID = "minioadmin";
  process.env.AWS_SECRET_ACCESS_KEY = "minioadmin";
}

// Disable email verification in tests (SMTP vars from .env would enable it)
delete process.env.SMTP_HOST;
delete process.env.SMTP_PORT;
delete process.env.SMTP_USER;
delete process.env.SMTP_PASS;
delete process.env.SMTP_FROM;

// Disable Google and Microsoft social auth in tests
delete process.env.GOOGLE_CLIENT_ID;
delete process.env.GOOGLE_CLIENT_SECRET;
delete process.env.MICROSOFT_CLIENT_ID;
delete process.env.MICROSOFT_CLIENT_SECRET;
delete process.env.MICROSOFT_TENANT_ID;

// Clear env-driven system provider keys — local dev configurations
// shouldn't leak into the test suite (they'd populate the registry
// asymmetrically and break the zero-footprint invariant).
delete process.env.SYSTEM_PROVIDER_KEYS;
if (!TIER0) {
  process.env.DOCKER_SOCKET = "http://localhost:2375";
}

// Belt-and-suspenders: when `bun test` runs from the monorepo root, the
// CLI's own bunfig preload (which sets these) is ignored in favour of this
// one. Without them, tests launched from a real terminal (not CI) inherit
// isTTY=true and diverge: login pops real browser tabs, openapi emits ANSI
// colors the snapshots don't expect, and the non-TTY prompt guards block
// waiting for input. Force non-TTY + no-color + no-open so bun:test behaves
// identically whether launched from a TTY shell or CI.
process.env.APPSTRATE_CLI_NO_OPEN = "1";
process.env.NO_COLOR = "1";
Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
Object.defineProperty(process.stderr, "isTTY", { value: false, configurable: true });

if (TIER0) {
  // ─── tier0 core migrations ─────────────────────────────────
  // The throwaway data directory is seeded from a cached, already-migrated
  // cluster (`journalDump`, keyed on the migration files). Importing the db
  // client then opens it and the core Drizzle migrations run in-process — a
  // no-op on the seeded ledger — through the same walker as the embedded boot
  // path (no drift).
  const { seedMigratedDataDir } = await import("../../apps/api/test/helpers/journal.ts");
  await seedMigratedDataDir(process.env.PGLITE_DATA_DIR!);
  // migrate.ts lives under apps/api where the @appstrate/db/client alias
  // resolves; its own alias import initializes the (single, shared) PGlite
  // instance that the test helpers + app code also use. Importing the client
  // by relative path here would create a SECOND module instance (symlinked
  // workspace) with its own uninitialized db — so we don't.
  const { applyCorePGliteMigrations } = await import("../../apps/api/src/lib/pglite-migrate.ts");
  await applyCorePGliteMigrations(resolve(import.meta.dir, "../../packages/db/drizzle"));
  // Close the embedded PGlite client after the whole suite. Its open handle
  // keeps the event loop alive, so bun force-terminates with a non-zero exit
  // code even on a fully-green run. A top-level `afterAll` in a preload runs
  // ONCE after all tests, so closing here releases the handle for a clean exit
  // without disturbing the shared `db` singleton mid-run.
  const { closeDb } = await import("../../apps/api/test/helpers/db.ts");
  const { afterAll: afterAllTier0 } = await import("bun:test");
  afterAllTier0(async () => {
    await closeDb();
  });
} else {
  // ─── MinIO bucket creation ─────────────────────────────────
  // Create the test bucket via mc inside the MinIO container (idempotent).
  const mcAlias = Bun.spawnSync(
    [
      "docker",
      "exec",
      TEST_MINIO_CONTAINER,
      "mc",
      "alias",
      "set",
      "local",
      "http://localhost:9000",
      "minioadmin",
      "minioadmin",
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (mcAlias.exitCode === 0) {
    Bun.spawnSync(
      [
        "docker",
        "exec",
        TEST_MINIO_CONTAINER,
        "mc",
        "mb",
        "--ignore-existing",
        "local/test-bucket",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
  }

  // ─── DinD: pre-pull alpine image ───────────────────────────
  // Pull alpine:3.20 into the DinD daemon so docker API tests don't wait for pulls.
  Bun.spawnSync(["docker", "-H", "tcp://localhost:2375", "pull", "alpine:3.20"], {
    stdout: "pipe",
    stderr: "pipe",
  });

  // ─── Migrations ────────────────────────────────────────────
  // Drop and recreate the test DB to ensure a clean slate (fresh migration).
  // Uses psql via the test postgres container to avoid needing a local client.
  const psqlAdmin = (sqlCommand: string): void => {
    Bun.spawnSync(
      [
        "docker",
        "exec",
        TEST_POSTGRES_CONTAINER,
        "psql",
        "-U",
        TEST_DB_USER,
        "-d",
        "postgres",
        "-c",
        sqlCommand,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
  };

  psqlAdmin(
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${TEST_DB_NAME}' AND pid <> pg_backend_pid();`,
  );
  psqlAdmin(`DROP DATABASE IF EXISTS ${TEST_DB_NAME};`);
  psqlAdmin(`CREATE DATABASE ${TEST_DB_NAME};`);

  // Run drizzle-kit migrate as a subprocess from the packages/db directory,
  // since the postgres driver is a dependency of @appstrate/db, not @appstrate/api.
  const dbDir = resolve(import.meta.dir, "../../packages/db");
  const result = Bun.spawnSync(["bun", "drizzle-kit", "migrate"], {
    cwd: dbDir,
    env: { ...process.env, DATABASE_URL: TEST_DATABASE_URL },
    stdout: "pipe",
    stderr: "pipe",
  });

  if (result.exitCode !== 0) {
    const stderr = result.stderr.toString();
    const stdout = result.stdout.toString();
    throw new Error(
      `Migration failed (exit ${result.exitCode}):\nstderr: ${stderr}\nstdout: ${stdout}`,
    );
  }
}

// ─── Module discovery + truncation registration ─────────────
// Auto-discover every module in the repo and wire up its test infrastructure.
// We do this from the root preload (not per-module) so that `bun test` from
// any directory sees a consistent state.
//
// The two layouts, and the `test/tables.ts` / `test/requirements.ts`
// conventions beside them, are described in `./modules.ts` — which the tier-0
// runner reads too, so that a module this preload refuses to load is also a
// module whose tests bun does not collect.

const repoRoot = resolve(import.meta.dir, "../..");
const moduleEntries: DiscoveredModule[] = discoverModules(repoRoot);

// Dynamic imports are async — bun supports top-level await in preloads.
const { registerTruncationTables } = await import("../../apps/api/test/helpers/db.ts");
const { registerTestModule, registerDeclinedModule } =
  await import("../../apps/api/test/helpers/test-modules.ts");

// Phase 1: discover modules and register them. We collect imported modules
// into a local list, then use the shared `collectModuleContributions()`
// helper from module-loader.ts to aggregate Better Auth plugins + Drizzle
// schemas in one place — the production boot path uses the same helper
// (via `getModuleContributions()`), so tests and prod cannot drift.
const importedModules: AppstrateModule[] = [];

for (const { dir: moduleDir, entry: indexFile } of moduleEntries) {
  // Read the module's requirements AFTER the env block above, not beside
  // discovery: `requirements.ts` is TypeScript and may derive its values from
  // the platform test env (DATABASE_URL and friends) at load time.
  const requirements = await loadModuleRequirements(moduleDir);

  if (skipsInTier(requirements, TIER0)) {
    // Never silent. A module missing from the run makes a green tier-0 read as
    // coverage it does not have, and nothing else here would say so.
    console.warn(
      `⚠ tier0: skipping module ${relative(repoRoot, moduleDir)} — it requires a real PostgreSQL.`,
    );
    registerDeclinedModule(indexFile);
    continue;
  }

  // Modules cache their configuration at import/init, so this precedes the
  // import. It overrides the ambient environment, like the platform's own
  // DATABASE_URL above: the suite truncates and drops the tables it is pointed
  // at, and a developer `.env` (Bun auto-loads it) may name a real one.
  Object.assign(process.env, requirements.env ?? {});

  // Register the module itself so getTestApp() can mount its router
  const imported: { default?: AppstrateModule } = await import(indexFile);
  if (imported.default) {
    registerTestModule(imported.default);
    importedModules.push(imported.default);
  }

  // Register its tables for per-test truncation
  const tablesFile = join(moduleDir, "test", "tables.ts");
  if (!existsSync(tablesFile)) continue;
  const tables: { default?: readonly string[] } = await import(tablesFile);
  if (tables.default) {
    registerTruncationTables(tables.default);
  } else {
    throw new Error(
      `${tablesFile} must default-export a readonly string[] of tables (children first, FK-safe).`,
    );
  }
}

// Phase 2: initialize Better Auth singleton with every module's plugins.
// The production code path calls createAuth() from boot.ts after
// loadModules(); tests don't go through boot(), so we initialize directly
// here. `collectModuleContributions()` is the shared aggregator used by
// both paths — types flow through as `BetterAuthPluginList`, no `never`
// cast needed at this layer. Subsequent `getTestApp({ modules })` calls
// reuse this singleton so strategy tests and E2E OAuth flow tests see a
// coherent auth surface with no double-initialization cost.
const {
  collectModuleContributions,
  collectModulePermissions,
  emitEvent,
  loadModulesFromInstances,
} = await import("../../apps/api/src/lib/modules/module-loader.ts");
const { setModulePermissionsProvider, setPermissionDenialHandler } =
  await import("@appstrate/core/permissions");
const { createAuth, setPostBootstrapOrgHook } = await import("../../packages/db/src/auth.ts");
const { betterAuthRateLimitStorage } =
  await import("../../apps/api/src/infra/rate-limit/better-auth-storage.ts");
const { resetBetterAuthRateLimitBuckets } = await import("../../apps/api/test/helpers/redis.ts");
const { CLIENT_IP_HEADER } = await import("../../apps/api/src/lib/client-ip.ts");

// Register module RBAC contributions BEFORE the plugins are built — mirrors
// boot.ts, where `loadModules()` runs ahead of `createAuth()`. Plugin
// factories read `getModuleEndUserAllowedScopes()` at construction; phase 3
// re-sets an identical snapshot.
const preloadRbacSnapshot = collectModulePermissions(importedModules);
setModulePermissionsProvider(() => preloadRbacSnapshot);

// A thunk, not a list — same contract as boot.ts. `_rebuildAuthForTesting()`
// re-invokes it, so a test that flips an env flag mid-suite gets plugin
// instances built against the new env, and never re-initializes the ones the
// previous build already mutated.
//
// The snapshot is re-installed INSIDE the thunk because plugin construction
// reads it (OIDC's self-service scope ceiling is
// `OIDC_IDENTITY_SCOPES ∪ getModuleEndUserAllowedScopes()`), and the live
// provider is volatile in tests: `getTestApp({ modules })` re-installs a
// snapshot narrowed to that file's module list on every call. In production
// the ceiling is always the FULL loaded module set — `createAuth()` runs
// after `loadModules()` — so a rebuild must see the full set too, not
// whichever subset the last-loaded test file happened to leave behind. The
// harness restores its own view on the next `getTestApp()` call, which is
// already how it recovers from the resets `module-loader.test.ts` does.
//
// `rateLimitStorage` and `clientIpHeader` are the production values, not
// stand-ins: the storage rides the same limiter factory (real Redis in tier3,
// in-memory in tier0) so the tests exercise Better Auth's limiter for real.
createAuth({
  plugins: () => {
    setModulePermissionsProvider(() => preloadRbacSnapshot);
    return collectModuleContributions(importedModules).betterAuthPlugins as ReturnType<
      Parameters<typeof createAuth>[0]["plugins"]
    >;
  },
  rateLimitStorage: betterAuthRateLimitStorage(),
  rateLimitEnabled: true,
  clientIpHeader: CLIENT_IP_HEADER,
});

// Phase 3: run each module's `init(ctx)` — the same topo-sorted pipeline
// production uses, via the entry point that exists for exactly this
// (`loadModulesFromInstances`, "for tests"). The harness used to skip it and
// call `createRouter()` straight off the discovered module (issue #989), so
// every module served requests against whatever degraded baseline its
// no-context fallback supplied — for chat that meant the #968/#971 admission
// gate answering `null` (fail-open) and the #965 file teardown resolving
// to a no-op. Tests believed they exercised two post-incident guards that
// were not wired at all, and would have kept passing if either were deleted.
//
// Order matters: this must run AFTER `createAuth()` (a module's `init` may
// call into the auth singleton, as OIDC's instance-client provisioning does)
// and BEFORE any `getTestApp()` call, which is why it lives in the preload
// rather than in the app helper — `getTestApp()` is synchronous and hundreds
// of call sites depend on that.
const { buildModuleInitContext } = await import("../../apps/api/src/lib/modules/registry.ts");
await loadModulesFromInstances(importedModules, buildModuleInitContext());

// Phase 4: seed the system-integration registry once, for the whole run.
// `isOfferedSystemIntegration()` fails fast on access-before-init — boot.ts calls
// `initSystemIntegrations()` before any request is served, and the accessor
// throws rather than lazily self-initializing. A test file that drives an
// activation service directly instead of through HTTP
// (`activatePackageWithin` → `isActiveHere` → `isOfferedSystemIntegration`) never
// reaches that boot step, so the registry has to be armed here, next to the
// other process-wide singletons. Empty is the canonical test baseline: the
// deployment offers no system integration unless a file seeds one with
// `initSystemIntegrations([...])`, and `__resetSystemIntegrationsForTest()`
// returns to exactly this state.
const { initSystemIntegrations } =
  await import("../../apps/api/src/services/integration-client-registry.ts");
initSystemIntegrations([]);

// Run launches are refused until the boot's run-capacity phase ends
// (`assertRunCapacityReady`); the harness never runs that phase, so mark it
// done once for the whole process. A test that resets the flag restores it.
const { markRunCapacityReady } =
  await import("../../apps/api/src/services/orchestrator/agent-runtime-readiness.ts");
markRunCapacityReady();

// Mirror the production post-bootstrap wiring (boot.ts) so the bootstrap
// after-hook does the same provisioning under test as it does in prod.
// Without this, the bootstrap test would only ever see the org row — the
// default space + hello-world agent + onOrgCreate emit (issue #228) would
// never run in CI, and any regression in that wiring would slip past us.
const { createDefaultSpace } = await import("../../apps/api/src/services/spaces.ts");
const { provisionDefaultAgentForOrg } =
  await import("../../apps/api/src/services/default-agent.ts");
setPostBootstrapOrgHook(async ({ orgId, slug, userId, userEmail }) => {
  await emitEvent("onOrgCreate", orgId, userEmail);
  const defaultSpace = await createDefaultSpace(orgId, userId).catch(() => null);
  if (defaultSpace) {
    await provisionDefaultAgentForOrg(orgId, slug, userId, defaultSpace.id).catch(() => {});
  }
});

// ─── Global auto-reset for process-wide singletons ────────────
// Both resets below cover state that is process-wide, and many test files share
// one process, so leaving either to individual files means every file has to
// remember it.
//
// `setPermissionDenialHandler` writes a module-level singleton inside
// `@appstrate/core/permissions`. A test that installs a custom handler and
// forgets to clean up would leak it into every subsequent test file. The
// handler comes from the single dynamic `@appstrate/core/permissions` import
// above, which keeps this preload uncoupled from the core types at top level.
//
// Better Auth's limiter is armed for the whole suite (`rateLimitEnabled` above)
// and its built-in rule caps `/sign-in*` and `/sign-up*` at 3 per 10 s per
// address — one address, shared by every test. Dropping the buckets after each
// test is what lets a file sign a user in without budgeting for its neighbours.
const { afterEach, afterAll } = await import("bun:test");
afterEach(async () => {
  setPermissionDenialHandler(null);
  await resetBetterAuthRateLimitBuckets();
});
// Registered last: `afterAll` hooks run in order, and PGlite is closed by then.
afterAll(removeTmpdir);
