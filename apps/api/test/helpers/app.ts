// SPDX-License-Identifier: Apache-2.0

/**
 * Test application builder.
 *
 * Creates a Hono app with the same middleware chain and routes as the production app,
 * but WITHOUT calling boot() (no Docker, no S3, no system packages, no scheduler).
 *
 * Mounts core routes plus every module discovered by the root test preload (see
 * test/setup/preload.ts and test-modules.ts). Discovery is filesystem-based — any
 * directory under apps/api/src/modules/<name>/ with an index.ts is picked up.
 *
 * Default behavior: the preload populates a shared registry before any test
 * file runs, and getTestApp() reads from it. Core tests and module tests thus
 * share a single cached app, which matters when `bun test` runs from the repo
 * root with its recursive file glob (one process, one app).
 *
 * Escape hatch: pass `{ modules: [...] }` to bypass discovery and get a fresh
 * app with an explicit module list. Use `{ modules: [] }` to assert the
 * zero-footprint invariant (no modules → no module routes, no module
 * space-scoped prefixes). The explicit path never touches the singleton cache.
 */
import { Hono, type Context } from "hono";
import { requestId } from "../../src/middleware/request-id.ts";
import { clientIp } from "../../src/middleware/client-ip.ts";
import { errorHandler } from "../../src/middleware/error-handler.ts";
import { apiCors } from "../../src/lib/cors.ts";
import { apiVersion } from "../../src/middleware/api-version.ts";
import { isSpaceScopedPath, requireSpaceContext } from "../../src/middleware/space-context.ts";
import { idempotencyGuard } from "../../src/middleware/idempotency-guard.ts";
import { requestDone } from "../../src/middleware/request-done.ts";
import { shutdownGate } from "../../src/middleware/shutdown-gate.ts";
import { storableUrl } from "../../src/middleware/storable-url.ts";
import { getCachedOrgApiVersion } from "../../src/services/organizations.ts";
import { initSystemModelProviderKeys } from "../../src/services/model-registry.ts";
import { initSystemIntegrations } from "../../src/services/integration-client-registry.ts";
import { initRunLimits } from "../../src/services/run-limits.ts";
import { initProxyLimits } from "../../src/services/proxy-limits.ts";
import { seedTestModelProviders } from "./model-providers.ts";
import { skipAuth } from "../../src/lib/auth-paths.ts";
import { applyAuthPipeline } from "../../src/lib/auth-pipeline.ts";
import { createAuthBootstrapRouter } from "../../src/routes/auth-bootstrap.ts";
import {
  collectModulePermissions,
  collectPrincipalPermissions,
} from "../../src/lib/modules/module-loader.ts";
import { setModulePermissionsProvider } from "@appstrate/core/permissions";
import { setPrincipalPermissionsProviders } from "@appstrate/core/principal-permissions";
import { initAppConfig } from "../../src/lib/app-config.ts";
import { notFound } from "../../src/lib/errors.ts";
import { markFallback } from "../../src/lib/route-requirements.ts";
import { buildOpenApiSpec } from "../../src/openapi/index.ts";
import { createOpenApiSpecRouter } from "../../src/routes/openapi-spec.ts";
import { swaggerUI } from "@hono/swagger-ui";
import { createResponseValidationMiddleware } from "./response-validation.ts";

// Route imports
import { createAgentsRouter } from "../../src/routes/agents.ts";
import { createRunsRouter } from "../../src/routes/runs.ts";
import { createResponsesRouter } from "../../src/routes/responses.ts";
import { createRunsEventsRouter } from "../../src/routes/runs-events.ts";
import { createRunsRemoteRouter } from "../../src/routes/runs-remote.ts";
import { createSchedulesRouter } from "../../src/routes/schedules.ts";
import { createLibraryRouter } from "../../src/routes/library.ts";
import { createApiKeysRouter } from "../../src/routes/api-keys.ts";
import { createModelsRouter } from "../../src/routes/models.ts";
import { createModelProvidersOAuthRouter } from "../../src/routes/model-providers-oauth.ts";
import { createModelProviderCredentialsRouter } from "../../src/routes/model-provider-credentials.ts";
import { createModelConfigsRouter } from "../../src/routes/model-configs.ts";
import { createInternalRouter } from "../../src/routes/internal.ts";
import { createSpacesRouter } from "../../src/routes/spaces.ts";
import { createRolesRouter } from "../../src/routes/roles.ts";
import { createOrgRolesRouter } from "../../src/routes/org-roles.ts";
import { createNotificationsRouter } from "../../src/routes/notifications.ts";
import { createPackagesRouter } from "../../src/routes/packages.ts";
import { createOrgRealtimeRouter, createRealtimeRouter } from "../../src/routes/realtime.ts";
import { createEndUsersRouter } from "../../src/routes/end-users.ts";
import { createUploadsRouter, createUploadContentRouter } from "../../src/routes/uploads.ts";
import { createFilesRouter, createFilePreviewRouter } from "../../src/routes/files.ts";
import { createAdminStorageDeletionRouter } from "../../src/routes/admin-storage-deletion.ts";
import { createCredentialProxyRouter } from "../../src/routes/credential-proxy.ts";
import { createLlmProxyRouter, createRunLlmProxyRouter } from "../../src/routes/llm-proxy.ts";
import { LLM_PROXY_MOUNT, RUN_LLM_PROXY_MOUNT } from "@appstrate/runner-pi";
import { getDiscoveredModules } from "./test-modules.ts";
import healthRouter from "../../src/routes/health.ts";
import { createIntegrationsRouter } from "../../src/routes/integrations.ts";
import { createOrgIntegrationsRouter } from "../../src/routes/org-integrations.ts";
import { createOrgPackagesRouter } from "../../src/routes/org-packages.ts";
import { createConnectionRequestsRouter } from "../../src/routes/connection-requests.ts";
import { createCrossSpaceReadsRouter } from "../../src/routes/cross-space-reads.ts";
import { createAssistantRouter } from "../../src/routes/assistant.ts";
import orgsRouter from "../../src/routes/organizations.ts";
import { ORG_PATH_MIDDLEWARE } from "../../src/middleware/org-path-context.ts";
import meRouter from "../../src/routes/me.ts";
import profileRouter from "../../src/routes/profile.ts";
import invitationsRouter from "../../src/routes/invitations.ts";
import { createOAuthClientMetadataRouter } from "../../src/routes/oauth-client-metadata.ts";
import welcomeRouter from "../../src/routes/welcome.ts";
import {
  inProcessRunTransport,
  setInProcessRunTransport,
} from "../../src/services/run-launcher/run-transport.ts";
import { SYNTHETIC_SUBSCRIPTION_MODEL_BASE_URLS } from "./test-oauth-provider.ts";

import type { AppstrateModule } from "@appstrate/core/module";
import type { AppEnv } from "../../src/types/index.ts";

interface GetTestAppOptions {
  /**
   * Explicit module list to mount. When provided, bypasses the preload-
   * populated discovery registry and returns a fresh (non-cached) app.
   *
   * Pass `[]` to assert the zero-footprint invariant: a core-only app with
   * no module routes, no module space-scoped prefixes, no module-contributed
   * middleware. Core tests that want to prove isolation should use this.
   */
  modules?: readonly AppstrateModule[];
}

let cachedApp: Hono<AppEnv> | null = null;

/** The transport this helper last handed in-process runs; `null` before the first app. */
let composedTransport: ReturnType<typeof inProcessRunTransport> | null = null;

/**
 * What an in-process run of this test process travels on, as production composes it: its run
 * llm-proxy is the test app, re-entered through `app.fetch`. A synthetic subscription provider
 * answers a refusal the model client does not retry, so the run ends at once, as it would on a
 * subscription that serves no such model; any other provider is the network.
 *
 * The transport is one per process, so each `getTestApp()` call hands it the app it returns: a
 * run launched through an app built for an explicit module list re-enters that app, whichever
 * file ran before in the same process. A transport a test set itself is left in place.
 */
function composeInProcessRuns(app: Hono<AppEnv>): void {
  if (composedTransport !== null && inProcessRunTransport() !== composedTransport) return;
  setInProcessRunTransport({
    platform: async (request) => app.fetch(request),
    provider: async (request) =>
      SYNTHETIC_SUBSCRIPTION_MODEL_BASE_URLS.some((base) => request.url.startsWith(`${base}/`))
        ? Response.json(
            { error: { message: "a synthetic test provider serves no model" } },
            { status: 404 },
          )
        : fetch(request),
  });
  composedTransport = inProcessRunTransport();
}

// Initialize boot-time singletons that core routes depend on.
initSystemIntegrations(); // SYSTEM_INTEGRATIONS — empty array in test; tests seed via initSystemIntegrations([...])
initRunLimits(); // PLATFORM_RUN_LIMITS / INLINE_RUN_LIMITS — defaults when unset
initProxyLimits(); // LLM_PROXY_LIMITS / CREDENTIAL_PROXY_LIMITS — defaults when unset
// Seed the runtime model-provider registry to the canonical test
// baseline. Tests bypass boot.ts so the usual module-contribution
// aggregation has to happen here. The helper lives in
// `./model-providers.ts` so unit tests that only need the reseed don't
// have to import the full Hono app builder. MUST run before
// initSystemModelProviderKeys() because env entries resolve their
// apiShape/baseUrl from the registry by providerId.
seedTestModelProviders();
initSystemModelProviderKeys(); // initializes from SYSTEM_PROVIDER_KEYS env var (empty array in test)
await initAppConfig(); // initializes app config (routes like organizations.ts call getAppConfig())

/**
 * Get the test Hono app (singleton — created once per test run).
 *
 * Mirrors the production middleware chain from index.ts:
 * CORS → error handler → request ID → Better Auth → API key auth → org context → routes
 *
 * Skips: boot(), static files, SPA fallback, billing routes.
 */
export function getTestApp(options?: GetTestAppOptions): Hono<AppEnv> {
  // Explicit module list → always return a fresh app (never touches the
  // singleton cache, so core "modules: []" tests stay isolated from the
  // preload-discovered default space used by every other test).
  const explicit = options?.modules !== undefined;
  const extraModules = explicit ? options!.modules! : getDiscoveredModules();

  // Register module RBAC contributions BEFORE returning the app — mirrors
  // production wiring in `initSortedModules()`, which calls
  // `setModulePermissionsProvider` before init() runs so
  // `orgPermissions(role)` / `presetPermissions(preset)` already see module
  // grants when modules are
  // loaded. Without this, module-owned resources (e.g. `webhooks:*`,
  // `oauth-clients:*` after they were extracted out of the static core
  // catalog) are absent from the session's permission Set and every
  // guarded route 403s.
  //
  // This call sits OUTSIDE the cached-app check because
  // `module-loader.test.ts` legitimately resets the provider in its
  // `beforeEach`, and a subsequent integration test that reuses the
  // cached `cachedApp` would otherwise hit an empty module permission
  // snapshot. Computing the snapshot is cheap — single pass over the
  // contributions array — so re-registering per call is acceptable.
  const rbacSnapshot = collectModulePermissions(extraModules);
  setModulePermissionsProvider(() => rbacSnapshot);
  // Same order as `initSortedModules()`: `mayGrant` is validated against the
  // merged vocabulary the line above just registered.
  setPrincipalPermissionsProviders(collectPrincipalPermissions(extraModules));

  if (!explicit && cachedApp) {
    composeInProcessRuns(cachedApp);
    return cachedApp;
  }

  const app = new Hono<AppEnv>();

  // Error handler
  app.onError(errorHandler);

  // Request-Id
  app.use("*", requestId());

  // Client IP — same position as production (`apps/api/src/index.ts`): it
  // resolves the address under `TRUST_PROXY` and stamps it on the inbound
  // Request, so Better Auth reads the platform's answer here too. Under
  // `app.request()` there is no socket, `getConnInfo` throws and the
  // middleware absorbs it.
  app.use("*", clientIp());

  // CORS
  app.use("*", apiCors("*"));

  // Response-contract gate: validate every JSON response against its OpenAPI
  // schema, fail-closed. The spec is assembled from the SAME module set this
  // app mounts (core-only when `modules: []`), so module routes are checked
  // against their own contributed paths/schemas. Registered before any route
  // so it wraps them all. See ./response-validation.ts for scope + behavior.
  const moduleApiPaths = Object.assign({}, ...extraModules.map((m) => m.openApiPaths?.() ?? {}));
  const moduleApiSchemas = Object.assign(
    {},
    ...extraModules.map((m) => m.openApiComponentSchemas?.() ?? {}),
  );
  const moduleApiTags = extraModules.flatMap((m) => m.openApiTags?.() ?? []);
  const spec = buildOpenApiSpec(moduleApiPaths, moduleApiSchemas, moduleApiTags);
  // On by default (CI enforces it). `DISABLE_RESPONSE_CONTRACT=1` is an
  // escape hatch for debugging an unrelated failing test in isolation.
  if (process.env.DISABLE_RESPONSE_CONTRACT !== "1") {
    app.use("*", createResponseValidationMiddleware(spec));
  }

  app.use("*", storableUrl());

  // Health check (no auth)
  app.route("/", healthRouter);

  // Public OpenAPI document + viewer, pre-auth as in production — documented
  // operations, so the platform-app registration requires a route for them.
  app.route(
    "/",
    createOpenApiSpecRouter(() => spec),
  );
  app.get("/api/docs", swaggerUI({ url: "/api/openapi.json" }));

  // Cookie-less HTML preview — mounted BEFORE the auth pipeline (mirrors
  // production wiring in `apps/api/src/index.ts`) so no cookie/API-key/org/space
  // middleware runs on it; authorized solely by the signed `?t=` token.
  app.route("/", createFilePreviewRouter());

  // Shutdown gate — same position as production. Transparent until a test
  // calls `beginShutdownDrain()`.
  app.use("*", shutdownGate());

  // Module-contributed public paths (e.g. inbound webhooks, OIDC login page).
  // The test harness collects from `extraModules` directly — it does not go
  // through the production module loader registry, so we build the set once
  // here and reuse it for the auth pipeline and the downstream middlewares.
  const modulePublicPaths = new Set(extraModules.flatMap((m) => m.publicPaths ?? []));

  // Bootstrap-token redemption (#344 Layer 2b) — registered BEFORE the
  // Better Auth catch-all so the more-specific path wins. Mirrors the
  // production wiring in `apps/api/src/index.ts`.
  app.route("/api/auth/bootstrap", createAuthBootstrapRouter());

  // Shared auth pipeline — mirrors production exactly. Accessors return the
  // same snapshotted values every call (the test module list does not change
  // across a run).
  const moduleAuthStrategies = extraModules.flatMap((m) => m.authStrategies?.() ?? []);
  applyAuthPipeline(app, {
    publicPaths: () => modulePublicPaths,
    authStrategies: () => moduleAuthStrategies,
  });

  // Space context middleware: resolve X-Space-Id for space-scoped routes.
  // The prefix list is imported, not re-listed — see `isSpaceScopedPath`.
  const spaceContextMiddleware = requireSpaceContext();
  app.use("*", async (c, next) => {
    if (skipAuth(c.req.path, modulePublicPaths, c.req.raw.headers)) return next();
    if (!c.get("user")) return next();
    if (!isSpaceScopedPath(c.req.path)) return next();
    return spaceContextMiddleware(c, next);
  });

  // API versioning — mirrors production: read settings stashed on context
  // by `requireOrgContext` (session auth), fall back to the cached pin reader
  // for auth paths that resolve orgId inline (API key, module strategies).
  const apiVersionMiddleware = apiVersion(async (orgId, c) => {
    const settings = c.get("orgSettings");
    if (settings) return settings.api_version ?? null;
    return getCachedOrgApiVersion(orgId);
  });
  app.use("*", async (c, next) => {
    if (skipAuth(c.req.path, modulePublicPaths, c.req.raw.headers)) return next();
    if (!c.get("user")) return next();
    return apiVersionMiddleware(c, next);
  });

  // `Idempotency-Key` honesty guard — mirrors production wiring in
  // `apps/api/src/index.ts` (last middleware, before every router).
  app.use("*", idempotencyGuard());

  // `request_done` after a session mutation — mirrors production wiring.
  app.use("/api/*", requestDone());

  // Mount routes (same order as production)
  const agentsRouter = createAgentsRouter();
  const runsRouter = createRunsRouter();
  const schedulesRouter = createSchedulesRouter();

  // Org context for the `/api/orgs/:orgId*` family, where the org comes from the
  // PATH. Mounted here — before the orgs router AND before every module router
  // below — so a module mounting under `/api/orgs/:orgId/…` (oidc's
  // `access-grants`) inherits it instead of deriving its own, ceiling-free, set.
  app.use("/api/orgs/:orgId/*", ...ORG_PATH_MIDDLEWARE);

  app.route("/api/orgs", orgsRouter);
  app.route("/api/orgs", createCrossSpaceReadsRouter());
  app.route("/api/orgs", createAssistantRouter());
  // The organization stream, `/api/orgs/{orgId}/realtime`: pipeline-exempt like `/api/realtime/*`.
  app.route("/api/orgs", createOrgRealtimeRouter());
  app.route("/api/me", meRouter);
  app.route("/api/library", createLibraryRouter());
  app.route("/api/org-roles", createOrgRolesRouter());
  app.route("/api/agents", agentsRouter);
  app.route("/api", createNotificationsRouter());
  // HMAC-signed event ingestion. Must mount BEFORE runsRouter so the
  // more-specific `/runs/:id/events` path wins — mirrors the
  // production wiring in `apps/api/src/index.ts`.
  app.route("/api", createRunsEventsRouter());
  // Runner-facing remote-run creation (`POST /api/runs/remote` + sink
  // extension). Mounts under `/api` because the router declares its own
  // `/runs/...` prefixes — same shape as production.
  app.route("/api", createRunsRemoteRouter());
  app.route("/api", runsRouter);
  app.route("/api", createResponsesRouter());
  app.route("/api", schedulesRouter);
  app.route("/api/packages", createPackagesRouter());
  app.route("/api/end-users", createEndUsersRouter());
  // FS direct-upload sink MUST register BEFORE /api/uploads — more specific
  // path first. Mirrors production wiring in `apps/api/src/index.ts`.
  app.route("/api/uploads/_content", createUploadContentRouter());
  app.route("/api/uploads", createUploadsRouter());
  app.route("/api", createFilesRouter());
  // Platform-operator storage-deletion outbox. Mirrors production wiring; the
  // route family carries its own operator guard (session + `platform` realm +
  // `AUTH_PLATFORM_ADMIN_EMAILS`), which is what its tests exercise.
  app.route("/api/admin/storage-deletion-jobs", createAdminStorageDeletionRouter());
  for (const mod of extraModules) {
    const moduleRouter = mod.createRouter?.();
    // Modules mount at the HTTP origin root — they declare full paths
    // (`/api/*` for business endpoints, `/.well-known/*` for RFC-specified
    // well-known URIs). Matches production wiring in
    // `apps/api/src/index.ts` → `registerModuleRoutes`.
    if (moduleRouter) app.route("/", moduleRouter);
  }
  app.route("/api/api-keys", createApiKeysRouter());
  app.route("/api/models", createModelsRouter());
  app.route("/api/model-configs", createModelConfigsRouter());
  app.route("/api/model-provider-credentials", createModelProviderCredentialsRouter());
  app.route("/api/model-providers-oauth", createModelProvidersOAuthRouter());
  app.route("/api/spaces", createSpacesRouter());
  app.route("/api/roles", createRolesRouter());
  app.route("/api", profileRouter);
  app.route("/api/realtime", createRealtimeRouter());
  app.route("/api/integrations", createIntegrationsRouter());
  app.route("/api/org-integrations", createOrgIntegrationsRouter());
  app.route("/api/org-packages", createOrgPackagesRouter());
  app.route("/api/connection-requests", createConnectionRequestsRouter());
  app.route("/api/credential-proxy", createCredentialProxyRouter());
  app.route(LLM_PROXY_MOUNT, createLlmProxyRouter());
  app.route("/invite", invitationsRouter);
  app.route("/oauth", createOAuthClientMetadataRouter());
  app.route("/api", welcomeRouter);
  app.route("/internal", createInternalRouter());
  app.route(RUN_LLM_PROXY_MOUNT, createRunLlmProxyRouter());

  // Mirrors production: unknown /api/* → 404 problem+json (no SPA fallback in tests).
  app.all(
    "/api/*",
    markFallback((c: Context<AppEnv>) => {
      const pathname = new URL(c.req.url).pathname;
      throw notFound(`API endpoint not found: ${c.req.method} ${pathname}`);
    }),
  );

  if (!explicit) cachedApp = app;
  composeInProcessRuns(app);
  return app;
}
