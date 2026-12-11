// SPDX-License-Identifier: Apache-2.0

import { Hono, type Context } from "hono";
import { getEnv } from "@appstrate/env";
import { recordProcessAnomaly } from "@appstrate/core/telemetry";
import { logger } from "./lib/logger.ts";
import {
  bootCritical,
  bootServing,
  bootRunCapacity,
  bootHousekeeping,
  probeUsercontentReachability,
} from "./lib/boot.ts";
import { createShutdownHandler } from "./lib/shutdown.ts";
import { isHostedLoopInference } from "./services/run-loop/platform-stop.ts";
import { isSpaceScopedPath, requireSpaceContext } from "./middleware/space-context.ts";
import { requestId } from "./middleware/request-id.ts";
import { accessLog } from "./middleware/access-log.ts";
import { telemetry } from "./middleware/telemetry.ts";
import { clientIp } from "./middleware/client-ip.ts";
import { errorHandler } from "./middleware/error-handler.ts";
import { bodyLimit } from "./middleware/body-limit.ts";
import { createAgentsRouter } from "./routes/agents.ts";
import { createRunsRouter } from "./routes/runs.ts";
import { createRunsRemoteRouter } from "./routes/runs-remote.ts";
import { createRunsEventsRouter } from "./routes/runs-events.ts";
import { createSchedulesRouter } from "./routes/schedules.ts";
import { createApiKeysRouter } from "./routes/api-keys.ts";
import { createProxiesRouter } from "./routes/proxies.ts";
import { createModelsRouter } from "./routes/models.ts";
import { createModelConfigsRouter } from "./routes/model-configs.ts";
import { createModelProviderCredentialsRouter } from "./routes/model-provider-credentials.ts";
import { createModelProvidersOAuthRouter } from "./routes/model-providers-oauth.ts";
import { createInternalRouter } from "./routes/internal.ts";
import { createSpacesRouter } from "./routes/spaces.ts";
import { createRolesRouter } from "./routes/roles.ts";
import { createOrgRolesRouter } from "./routes/org-roles.ts";
import { createNotificationsRouter } from "./routes/notifications.ts";
import { createPackagesRouter } from "./routes/packages.ts";
import { createRealtimeRouter } from "./routes/realtime.ts";
import { createEndUsersRouter } from "./routes/end-users.ts";
import { createUploadsRouter, createUploadContentRouter } from "./routes/uploads.ts";
import { createFilesRouter, createFilePreviewRouter } from "./routes/files.ts";
import { createAdminStorageDeletionRouter } from "./routes/admin-storage-deletion.ts";
import { createSpaFallbackHandler } from "./routes/spa.ts";
import { serveSpaBuild } from "./lib/static-cache.ts";
import healthRouter, { bootGate, markServerReady } from "./routes/health.ts";
import { createIntegrationsRouter } from "./routes/integrations.ts";
import { createOrgIntegrationsRouter } from "./routes/org-integrations.ts";
import { createOrgPackagesRouter } from "./routes/org-packages.ts";
import { createConnectionRequestsRouter } from "./routes/connection-requests.ts";
import { createCrossSpaceReadsRouter } from "./routes/cross-space-reads.ts";
import { createCredentialProxyRouter } from "./routes/credential-proxy.ts";
import { createLlmProxyRouter, createRunLlmProxyRouter } from "./routes/llm-proxy.ts";
import { LLM_PROXY_MOUNT, RUN_LLM_PROXY_MOUNT } from "@appstrate/runner-pi";
import { createLibraryRouter } from "./routes/library.ts";
import { createAuthBootstrapRouter } from "./routes/auth-bootstrap.ts";
import orgsRouter from "./routes/organizations.ts";
import { ORG_PATH_MIDDLEWARE } from "./middleware/org-path-context.ts";
import meRouter from "./routes/me.ts";
import profileRouter from "./routes/profile.ts";
import invitationsRouter from "./routes/invitations.ts";
import { createOAuthClientMetadataRouter } from "./routes/oauth-client-metadata.ts";
import welcomeRouter from "./routes/welcome.ts";
import { swaggerUI } from "@hono/swagger-ui";
import { createOpenApiSpecRouter } from "./routes/openapi-spec.ts";
import {
  getModulePublicPaths,
  getModuleAuthStrategies,
  registerModuleRoutes,
} from "./lib/modules/module-loader.ts";
import { ApiError, notFound } from "./lib/errors.ts";
import { markFallback } from "./lib/route-requirements.ts";
import { getPlatformOperations, registerPlatformApp } from "./lib/platform-app.ts";
import { setInProcessRunTransport } from "./services/run-launcher/run-transport.ts";
import { apiVersion } from "./middleware/api-version.ts";
import { idempotencyGuard } from "./middleware/idempotency-guard.ts";
import { getCachedOrgApiVersion } from "./services/organizations.ts";
import { getAppConfig, initAppConfig } from "./lib/app-config.ts";
import { skipAuth } from "./lib/auth-paths.ts";
import { applyAuthPipeline } from "./lib/auth-pipeline.ts";
import type { AppEnv } from "./types/index.ts";
import { apiCors } from "./lib/cors.ts";

// Fail-fast: validate all env vars at startup
const env = getEnv();

const app = new Hono<AppEnv>();

// Error handler — converts ApiError to RFC 9457 application/problem+json
app.onError(errorHandler);

// Request-Id — generates req_ prefixed ID, sets header + context variable
app.use("*", requestId());

// Telemetry — delegates to the telemetry provider's HTTP SERVER-span
// middleware (installed by an observability module at boot, e.g.
// `@appstrate/module-observability`). Registered right after `requestId()` so
// the span — and its bound logger trace context — covers the full handler
// chain. Pass-through no-op when no provider is installed.
app.use("*", telemetry());

// Access log — one `debug` line per request; after `telemetry()` for its trace ids.
app.use("*", accessLog());

// Client IP — captures `getConnInfo(c).remote.address` into a per-Request
// WeakMap so downstream code that only sees the bare `Request` (Better
// Auth plugin endpoints, OIDC strategy) can resolve the IP without
// trusting forwarded headers.
app.use("*", clientIp());

// Middleware
const trustedOrigins = env.TRUSTED_ORIGINS;

app.use("*", apiCors(trustedOrigins));

// Global body-size cap. Skipped for the public FS upload sink — that route
// authenticates via a signed token whose payload encodes its own size limit
// (up to 100 MB by design), enforced while the body streams to disk: the
// signed max replaces this cap and chunked encoding cannot bypass it.
const globalBodyLimit = bodyLimit(env.API_BODY_LIMIT_BYTES);
// Matches the agent-output ingestion POST — its body is a raw file stream
// (up to FILE_MAX_BYTES, 100 MiB by default) enforced mid-stream by
// the route's own counting cap, so the global JSON-sized cap must not reject it.
const RUN_FILE_UPLOAD_PATH = /^\/api\/runs\/[^/]+\/files$/;
app.use("*", async (c, next) => {
  if (c.req.path === "/api/uploads/_content") return next();
  // A run's own inference is capped by `LLM_PROXY_LIMITS.max_request_bytes`
  // on its router, so one knob sizes it.
  if (c.req.path.startsWith(`${RUN_LLM_PROXY_MOUNT}/`)) return next();
  if (c.req.method === "POST" && RUN_FILE_UPLOAD_PATH.test(c.req.path)) return next();
  return globalBodyLimit(c, next);
});

// Boot gate — 503 on every route until `bootServing()` (kicked off after
// the export at the bottom of this file) resolves. Registered BEFORE
// `healthRouter` so the probe is answered by the gate while starting.
// Definition + rationale: `routes/health.ts`.
app.use("*", bootGate());

// Health check — before auth middleware (no auth required)
app.route("/", healthRouter);

// OpenAPI docs — public (before auth middleware). Serves the spec
// `registerPlatformApp()` builds at the bottom of this file; the router reads
// it on the first request, after registration. Serialized once + ETag/304
// revalidation — see routes/openapi-spec.ts.
app.route(
  "/",
  createOpenApiSpecRouter(() => getPlatformOperations().spec),
);
app.get("/api/docs", swaggerUI({ url: "/api/openapi.json" }));

// Public llms.txt — points AI coding agents at the CLI + OpenAPI entry
// points for this instance. Served at the root so agents crawling
// `https://<instance>/llms.txt` (the emerging /llms.txt convention) find
// the right docs without guessing. Kept inline so the Docker image does
// not need to ship the repo-root markdown file.
const LLMS_TXT = `# Appstrate

> Open-source platform for running autonomous AI agents in sandboxed Docker containers. This instance exposes a REST API documented in OpenAPI 3.1; the \`appstrate\` CLI is the recommended control plane for AI coding agents.

## Control this instance from a coding agent

Install the CLI (\`curl -fsSL https://get.appstrate.dev | bash\` or \`bunx appstrate\`), then:

- \`appstrate login --instance <this-url>\` — RFC 8628 device flow, tokens land in the OS keyring
- \`appstrate openapi list --json\` — discover endpoints without loading the full 191-operation spec
- \`appstrate openapi show <operationId> --json\` — fully dereferenced operation schema for body construction
- \`appstrate api <METHOD> <path>\` — authenticated HTTP passthrough (\`curl\`-compatible), bearer never exposed

## Docs

- [CLI agent quickstart](https://github.com/appstrate/appstrate/blob/main/apps/cli/AGENTS.md): zero-to-first-run recipe, rules of engagement
- [Full CLI reference](https://github.com/appstrate/appstrate/blob/main/apps/cli/README.md): flags, exit codes, profile management
- [OpenAPI spec](/api/openapi.json): live, always current for this instance
- [Interactive API docs](/api/docs): Swagger UI
- [Source repository](https://github.com/appstrate/appstrate): Apache-2.0
`;
app.get("/llms.txt", (c) => c.text(LLMS_TXT));

// Cookie-less HTML file preview — mounted BEFORE the auth pipeline so no
// cookie/API-key/org/space middleware ever runs on it. Authorized solely by the
// short-lived signed token in the URL; serves untrusted agent HTML under a
// strict CSP + injected meta CSP. Dedicated `/preview/*` namespace, so it never
// collides with the `/files` SPA page route below.
app.route("/", createFilePreviewRouter());

// Shutdown gate — reject new write requests during graceful shutdown
let shuttingDown = false;

// Every mutating method must be drained, not just POST — a PUT/PATCH/DELETE
// arriving mid-shutdown would otherwise slip past the gate and race the
// in-flight wait, leaving a half-applied write behind.
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const SHUTDOWN_RETRY_AFTER_SECONDS = 5;

app.use("*", async (c, next) => {
  if (
    shuttingDown &&
    MUTATING_METHODS.has(c.req.method) &&
    // A loop this process hosts keeps calling its model during the shutdown wait.
    !isHostedLoopInference(c.req.method, c.req.path, c.req.header("Authorization"))
  ) {
    throw new ApiError({
      status: 503,
      code: "shutting_down",
      title: "Service Unavailable",
      detail: "Server is shutting down",
      // Short on purpose: behind a load balancer the retry lands on a live
      // replica (or this one's successor) within seconds, not after the drain.
      retryAfter: SHUTDOWN_RETRY_AFTER_SECONDS,
    });
  }
  return next();
});

// Bootstrap-token redemption — registered BEFORE the
// Better Auth catch-all so the more-specific path wins. This route owns
// its own gate (timing-safe token compare + DB-org-count check) and
// must NOT pass through Better Auth's normal `/api/auth/*` handler.
app.route("/api/auth/bootstrap", createAuthBootstrapRouter());

// Shared auth pipeline — mounts Better Auth handler, installs module
// auth strategies → Bearer API key → cookie session middleware, org
// context, and session permission resolution. The test harness
// (`apps/api/test/helpers/app.ts`) calls the same helper so the two
// cannot drift. Accessors are lazy: this is wired before `bootCritical()`
// finishes loading modules, so snapshotting here would miss module
// contributions.
applyAuthPipeline(app, {
  publicPaths: getModulePublicPaths,
  authStrategies: getModuleAuthStrategies,
});

// Space context middleware: resolve X-Space-Id for space-scoped routes.
// The prefix list itself lives in `middleware/space-context.ts` so this wiring
// and the test harness read the same one.
const spaceContextMiddleware = requireSpaceContext();
app.use("*", async (c, next) => {
  if (skipAuth(c.req.path, getModulePublicPaths(), c.req.raw.headers)) return next();
  if (!c.get("user")) return next();
  if (!isSpaceScopedPath(c.req.path)) return next();
  return spaceContextMiddleware(c, next);
});

// API versioning: resolve Appstrate-Version header > org setting > default.
// Session requests pass through `requireOrgContext`, which loads the org
// settings in the same query as the membership check — read them from
// context instead of hitting the organizations table again on every
// request. Non-session auth (API key, module strategies) resolves orgId
// inline without that middleware, so fall back to `getCachedOrgApiVersion`
// there: ONLY the pin is cached (10 s, `services/org-settings-cache.ts`), so
// the chat module's in-process `chatloop_` hops (two per tool call) cost one
// organizations query per org per window rather than one per hop, while the
// rest of `org_settings` — including the oidc SSO gate — still reads fresh.
// The `Appstrate-Version` header override never touches the cache: the
// middleware resolves it before this callback runs, so an explicit request
// for a version is always honoured immediately.
const apiVersionMiddleware = apiVersion(async (orgId, c) => {
  const settings = c.get("orgSettings");
  if (settings) return settings.api_version ?? null;
  return getCachedOrgApiVersion(orgId);
});
app.use("*", async (c, next) => {
  if (skipAuth(c.req.path, getModulePublicPaths(), c.req.raw.headers)) return next();
  if (!c.get("user")) return next();
  return apiVersionMiddleware(c, next);
});

// `Idempotency-Key` honesty guard — refuse the header on mutating routes that
// do not honour it, rather than ignoring it. Mounted last in the pipeline so
// auth/org/space failures still answer 401/403 first, and before every router
// below so it covers all of `routes/` and the module routers.
app.use("*", idempotencyGuard());

// Boot phase 1 — migrations, modules, auth, fail-fast config validation.
// Everything the route table's shape depends on. Phase 2 is kicked off after
// the export below, so the port binds without waiting for it.
// A refusal here (pending migration, pending data script, missing key…) is
// fatal like any boot failure, and logged as the same structured line rather
// than left to Bun's uncaught-error stack trace.
const criticalStartedAt = performance.now();
try {
  await bootCritical();
} catch (err) {
  logBootFailureAndExit(err);
}
const criticalMs = Math.round(performance.now() - criticalStartedAt);

// Initialize app config (async — modules may contribute structured data like OIDC client ID)
await initAppConfig();

// Build the per-request `<script>` that injects `window.__APP_CONFIG__`.
// Most fields are stable after boot (modules don't load/unload at runtime),
// but `bootstrapTokenPending` flips false the moment the operator claims
// an unattended install via `/api/auth/bootstrap/redeem`. Re-
// stringifying on every SPA request is ~1µs and means the post-claim
// page reload doesn't loop the user back into `/claim`.
import { isBootstrapTokenPending } from "./lib/bootstrap-token.ts";
function buildAppConfigScript(): string {
  const base = getAppConfig();
  const liveConfig = {
    ...base,
    features: { ...base.features, bootstrapTokenPending: isBootstrapTokenPending() },
  };
  return `<script>window.__APP_CONFIG__=${JSON.stringify(liveConfig)};</script>`;
}

// Graceful shutdown
const shutdown = createShutdownHandler(() => {
  shuttingDown = true;
});
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

// ── Process-level last-resort net ──────────────────────────────────────────
// Single-process, multi-tenant server: an async error that escapes EVERY
// request try/catch would otherwise crash Bun and take down every tenant. This
// is a BACKSTOP, not a fix — the known offender (an LLM stream teardown that
// rejects after the response is already on the wire) is caught at its source in
// `services/llm-proxy/metering.ts#guardSseTeardown`. A non-zero
// `appstrate.process.anomaly` rate under normal load signals a NEW escape to
// chase upstream, not a healthy steady state.
const UNCAUGHT_DRAIN_CEILING_MS = 35_000;
let crashing = false;

function formatProcessError(err: unknown): string {
  return err instanceof Error ? (err.stack ?? err.message) : String(err);
}

// A rejected promise leaves the event loop intact — log, meter, keep serving
// the other tenants. (Node's default since v15 would crash here.)
process.on("unhandledRejection", (reason) => {
  recordProcessAnomaly({ kind: "unhandledRejection" });
  logger.error("Unhandled promise rejection (kept alive)", {
    kind: "unhandledRejection",
    error: formatProcessError(reason),
  });
});

// A thrown exception that unwound to the top leaves the process in an undefined
// state — crash-only per Node guidance. Drain in-flight runs gracefully, then
// let the supervisor restart a clean process; force-exit if the drain hangs.
process.on("uncaughtException", (err, origin) => {
  recordProcessAnomaly({ kind: "uncaughtException" });
  logger.error("Uncaught exception (shutting down)", {
    kind: "uncaughtException",
    origin,
    error: formatProcessError(err),
  });
  if (crashing) return;
  crashing = true;
  const force = setTimeout(() => process.exit(1), UNCAUGHT_DRAIN_CEILING_MS);
  force.unref();
  void shutdown();
});

// Routes
const agentsRouter = createAgentsRouter();
const runsRouter = createRunsRouter();
const schedulesRouter = createSchedulesRouter();

// Org context for the `/api/orgs/:orgId*` family, where the org comes from the
// PATH. Mounted here — before the orgs router AND before every module router
// below — so a module mounting under `/api/orgs/:orgId/…` (oidc's
// `access-grants`) inherits it instead of deriving its own, ceiling-free, set.
app.use("/api/orgs/:orgId/*", ...ORG_PATH_MIDDLEWARE);

// Organization routes (no org context needed — self-managed auth)
app.route("/api/orgs", orgsRouter);
app.route("/api/orgs", createCrossSpaceReadsRouter());

// User-scoped identity routes — `/api/me/orgs` skips `requireOrgContext`
// (it is the prerequisite to setting `X-Org-Id`); the other routes run
// inside org (or space) context.
app.route("/api/me", meRouter);

app.route("/api/agents", agentsRouter);
app.route("/api", createNotificationsRouter());
// Unified-runner event ingestion — HMAC-authenticated, no user principal.
// Mounted BEFORE runsRouter so the more-specific `/runs/:id/events` path
// matches without falling through to `GET /runs/:id`. Path-pattern `skipAuth`
// bypass is declared in `lib/auth-pipeline.ts` so these never pass through
// the cookie/API-key auth layer.
app.route("/api", createRunsEventsRouter());
app.route("/api", createRunsRemoteRouter());
app.route("/api", runsRouter);
app.route("/api", schedulesRouter);
app.route("/api/packages", createPackagesRouter());
app.route("/api/end-users", createEndUsersRouter());
// Upload content sink MUST be registered BEFORE /api/uploads — more specific path first.
// Public path (no auth middleware — authenticated via HMAC token), rate-limited.
app.route("/api/uploads/_content", createUploadContentRouter());
app.route("/api/uploads", createUploadsRouter());
app.route("/api", createFilesRouter());
app.route("/api/admin/storage-deletion-jobs", createAdminStorageDeletionRouter());
app.route("/api/api-keys", createApiKeysRouter());
app.route("/api/proxies", createProxiesRouter());
app.route("/api/models", createModelsRouter());
app.route("/api/model-configs", createModelConfigsRouter());
app.route("/api/model-provider-credentials", createModelProviderCredentialsRouter());
app.route("/api/model-providers-oauth", createModelProvidersOAuthRouter());
app.route("/api/spaces", createSpacesRouter());
app.route("/api/roles", createRolesRouter());
app.route("/api/org-roles", createOrgRolesRouter());
app.route("/api/library", createLibraryRouter());
app.route("/api", profileRouter);
app.route("/api/realtime", createRealtimeRouter());
app.route("/api/integrations", createIntegrationsRouter());
app.route("/api/org-integrations", createOrgIntegrationsRouter());
app.route("/api/org-packages", createOrgPackagesRouter());
app.route("/api/connection-requests", createConnectionRequestsRouter());
app.route("/api/credential-proxy", createCredentialProxyRouter());
app.route(LLM_PROXY_MOUNT, createLlmProxyRouter());

// Public invitation routes (no auth required — path doesn't start with /api/ or /auth/)
app.route("/invite", invitationsRouter);

// Public OAuth Client ID Metadata Documents, fetched by integration authorization servers.
app.route("/oauth", createOAuthClientMetadataRouter());

// Welcome route (authenticated, cookie-based — org context not required)
app.route("/api", welcomeRouter);

// Internal routes (container-to-host, auth via run token — no JWT)
const internalRouter = createInternalRouter();
app.route("/internal", internalRouter);
// A platform run's own inference, metered by the llm-proxy (auth via run token).
app.route(RUN_LLM_PROXY_MOUNT, createRunLlmProxyRouter());

// Module routes — mounted at root. Modules declare full paths (typically
// `/api/<name>/*` for business endpoints, plus `/.well-known/*` for any
// RFC-specified well-known URI). MUST be mounted BEFORE the SPA `/*`
// catch-all below, otherwise the static fallback shadows module paths.
// No-op when no module exposes `createRouter()`.
registerModuleRoutes(app);

// Unknown /api/* → 404 problem+json. Without this the SPA fallback below would
// match every unknown API path and return index.html with a 200, breaking
// pass-through clients (CLI, curl, SDKs).
app.all(
  "/api/*",
  markFallback((c: Context<AppEnv>) => {
    const pathname = new URL(c.req.url).pathname;
    throw notFound(`API endpoint not found: ${c.req.method} ${pathname}`);
  }),
);

// Static files for UI (JS, CSS, images, fonts, the emoji dataset — skip index.html, served with
// config below), each with its caching policy: Hono's static middleware emits no `Cache-Control`
// and no validator of its own. Policy + rationale: `lib/static-cache.ts`.
serveSpaBuild(app, "./apps/web/dist");

// SPA fallback — serve index.html with injected app config for all non-asset
// routes. This is the ONLY response that carries the SPA document, and so the
// only place the parent-side `frame-src` containment of agent-HTML previews can
// be attached. Definition + rationale: `routes/spa.ts`.
app.get("/*", markFallback(createSpaFallbackHandler(buildAppConfigScript)));

// Registered only now that every route is mounted: registration joins each
// documented operation onto its route and throws on one no route serves, so a
// spec/route mismatch refuses the boot. In-process dispatch reads it too.
registerPlatformApp(app);
// An in-process run reaches its llm-proxy through this app, never over a socket.
setInProcessRunTransport({
  platform: async (request) => app.fetch(request),
  provider: (request) => fetch(request),
});

// Start server — bind 0.0.0.0 so both IPv4 and IPv6 clients can connect
export default {
  port: env.PORT,
  hostname: "0.0.0.0",
  fetch: app.fetch,
  idleTimeout: 255,
};

logger.info("Server listening (starting up)", { port: env.PORT });

// Boot phase 2 — readiness by capacity. Deliberately NOT awaited: Bun binds the
// port once this module finishes evaluating, so awaiting here would keep the
// socket closed for the whole of it.
//   1. `bootServing()` (system-package sync, LISTEN/NOTIFY, cancel subscriber,
//      metering recovery): until it resolves the boot gate above answers 503 on
//      every route; then `markServerReady()` opens reads, auth and the dashboard.
//   2. `bootRunCapacity()` (orphan cleanup, runtime first initialisation, run
//      workers) and `bootHousekeeping()` run after. Until the first one calls
//      `markRunCapacityReady()`, every run launch is refused with 503
//      `run_capacity_starting` (`assertRunCapacityReady`, in the services).
//
// A rejection anywhere is fatal: the metering retry worker's init is
// deliberately uncaught upstream because a missing durable recovery channel can
// lose billable spend permanently.
const servingStartedAt = performance.now();
void bootServing()
  .then(() => {
    markServerReady();
    logger.info("Server ready", {
      port: env.PORT,
      // Since the process started (`performance.now()` counts from process start).
      startupMs: Math.round(performance.now()),
      criticalMs,
      servingMs: Math.round(performance.now() - servingStartedAt),
    });
    // Fire-and-forget reachability probe for USERCONTENT_URL.
    // Never awaited, never fatal; runs after readiness so it can't race the
    // boot gate's 503-until-ready window against a hairpin route.
    void probeUsercontentReachability();
    return Promise.all([bootRunCapacity(), bootHousekeeping()]);
  })
  .catch(logBootFailureAndExit);

/** Any boot failure, in either phase: one structured line, then exit 1. */
function logBootFailureAndExit(err: unknown): never {
  logger.error("Boot failed — exiting", {
    error: err instanceof Error ? (err.stack ?? err.message) : String(err),
  });
  process.exit(1);
}

// Proxy-upload diagnosability: with S3 storage and no
// S3_PUBLIC_ENDPOINT, upload URLs are signed against APP_URL and the browser
// PUTs the bytes there. If APP_URL is still a loopback address on a remotely
// reached production instance, every remote browser PUTs uploads at ITS OWN
// machine — the request never reaches this server, so nothing is logged and
// the failure is otherwise invisible server-side. Warn loudly at boot.
if (
  env.NODE_ENV === "production" &&
  env.S3_BUCKET &&
  !env.S3_PUBLIC_ENDPOINT &&
  /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(env.APP_URL)
) {
  logger.warn(
    "S3 storage is in proxy-upload mode (S3_PUBLIC_ENDPOINT unset) but APP_URL is a loopback address. " +
      "Browsers reaching this instance over the network will PUT uploads to their own machine and fail " +
      "without any server-side trace. Set APP_URL to this instance's public URL, or set " +
      "S3_PUBLIC_ENDPOINT to presign direct-to-bucket upload URLs instead.",
    { appUrl: env.APP_URL },
  );
}
