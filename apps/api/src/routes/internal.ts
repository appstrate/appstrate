// SPDX-License-Identifier: Apache-2.0

import { Hono } from "hono";
import type { Context } from "hono";
import { eq, and } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { packages, packageVersions } from "@appstrate/db/schema";
import { getErrorMessage } from "@appstrate/core/errors";
import { readJsonBody } from "@appstrate/core/request-body";
import { parseBearer } from "@appstrate/core/bearer";
import { zipArtifact } from "@appstrate/core/zip";
import { getLocalServer } from "@appstrate/core/integration";
import { downloadVersionZipForExecution } from "../services/package-storage.ts";
import { readPackageSnapshot } from "../services/package-files.ts";
import { getSystemPackages } from "../services/system-packages.ts";
import { logger } from "../lib/logger.ts";
import { parseSignedToken } from "../lib/run-token.ts";
import { verifyRunToken } from "../lib/verify-run-token.ts";
import { requireRunBoundMember } from "../lib/run-bound-connection.ts";
import {
  insertConnectionCalls,
  warnRunCallsNotJournaled,
} from "../services/credential-proxy/call-journal.ts";
import { RUN_ROUTE_RATE_PER_MIN, rateLimitByBearer } from "../middleware/rate-limit.ts";
import { recordRunDegradedIntegration } from "../services/state/runs.ts";
import {
  credentialRevisionSchema,
  integrationCallsBodySchema,
} from "@appstrate/core/sidecar-types";
import {
  assertRunDeclaresIntegration,
  requireRunBoundConnection,
} from "../services/run-integration-access.ts";
import { ApiError, notFound, conflict, invalidRequest, internalError } from "../lib/errors.ts";
import { actorFromIds, type Actor } from "../lib/actor.ts";
import {
  resolveLiveIntegrationCredentials,
  serializeIntegrationCredentialsWire,
} from "../services/integration-credentials-resolver.ts";
import {
  readIntegrationManifestForRun,
  type ResolvedIntegrationVersionMap,
} from "../services/integration-service.ts";
import {
  clearReachableUpstreamRejections,
  recordRequestedScopes,
} from "../services/integration-connections.ts";
import { SCOPED_PACKAGE_ROUTE } from "./scoped-package-route.ts";
import type { AppEnv } from "../types/index.ts";
import { orgOrSystemFilter } from "../lib/package-helpers.ts";
import {
  isConnectId,
  readConnectRunGrant,
  type ConnectRunGrant,
} from "../services/connect/connect-run-grant.ts";

/**
 * The caller behind a connect-run token, when the request carries one.
 *
 * `/internal/*` serves TWO disjoint token populations and they are never
 * interchangeable:
 *
 *   - a RUN token, whose id resolves to a `runs` row and whose reach is
 *     decided by walking the run's effective agent manifest;
 *   - a CONNECT-RUN token, whose id has no row anywhere and no agent at all,
 *     and whose reach is the {@link ConnectRunGrant} the launcher published for
 *     it (see `services/connect/connect-run-grant.ts`).
 *
 * Neither can be smuggled into the other's branch. The signature covers the
 * whole id (`lib/run-token.ts`), so only ids the platform minted verify at all,
 * and the two mint shapes are disjoint (`run_…` vs `connect_…`). Even if that
 * were not so, the two lookups hit different stores: a run id finds no grant
 * (this function refuses), and a connect id finds no `runs` row
 * (`verifyRunToken` 404s). Both directions fail closed structurally, not by
 * convention.
 */
interface ConnectCaller {
  connectId: string;
  grant: ConnectRunGrant;
}

/**
 * Resolve the Bearer to a connect-run caller, or `null` when it is not one —
 * in which case the route falls through to `verifyRunToken` UNCHANGED, keeping
 * the real-run path exactly as wide as it was.
 *
 * A missing / unsigned / unparseable Authorization header returns `null` too,
 * so `verifyRunToken` keeps owning those refusals and there is one place that
 * words them. What this function does NOT do is fall through for a VALID
 * connect token with no grant: that is a hard refusal here, because falling
 * through would report it as "Run not found" and hide the real cause (the
 * connect run is over, or never published a grant).
 */
async function connectCallerOrNull(c: Context): Promise<ConnectCaller | null> {
  const rawToken = parseBearer(c.req.header("Authorization"));
  if (!rawToken) return null;
  const id = parseSignedToken(rawToken);
  if (id === null || !isConnectId(id)) return null;
  const grant = await readConnectRunGrant(id);
  if (!grant) {
    // Absent, expired, or unreadable — one refusal for all three (the grant
    // reader collapses them deliberately). 404 mirrors the run path's "Run not
    // found" so the sidecar's status branching is unchanged.
    logger.warn("connect-run request rejected — no live authorization grant", { connectId: id });
    throw notFound("Connect run not found");
  }
  return { connectId: id, grant };
}

/**
 * Authorise a bundle fetch against the connect run's grant, which has no agent to consult.
 * Exact match on both axes, no ranges, no "latest":
 *   - the integration must be THE one the launcher built the spawn spec from;
 *   - a grant carrying a concrete version admits only that version;
 *   - a grant carrying `null` (a system integration, or a draft still unpublished) admits only
 *     the unversioned byte route, so it refuses a `?version=` outright rather than letting the
 *     request reach the `package_versions` lookup, where the grant would have become "any
 *     version of this integration".
 */
function assertConnectGrantCoversIntegrationBundle(
  integrationId: string,
  requestedVersion: string | undefined,
  caller: ConnectCaller,
): void {
  const { grant, connectId } = caller;
  if (grant.integrationId !== integrationId) {
    logger.warn("integration bundle request rejected — not this connect run's integration", {
      connectId,
      integrationId,
      grantedIntegrationId: grant.integrationId,
    });
    throw notFound(
      `Integration '${integrationId}' is not the integration this connect run connects`,
    );
  }
  assertBundleVersionPermitted(integrationId, grant.version, requestedVersion, { connectId });
}

/** The requested `?version=` must be exactly the permitted one (`null`: none may be named). */
function assertBundleVersionPermitted(
  integrationId: string,
  permitted: string | null,
  requested: string | undefined,
  caller: Record<string, string>,
): void {
  if ((requested ?? null) === permitted) return;
  logger.warn("integration bundle request rejected — version outside the authorised one", {
    ...caller,
    integrationId,
    requestedVersion: requested ?? null,
    permittedVersion: permitted,
  });
  throw notFound(
    `Version '${requested ?? ""}' is not the version this run resolved for '${integrationId}'`,
  );
}

/**
 * Authorise a credentials read against the connect run's grant. Replaces
 * `assertRunDeclaresIntegration` — one integration, exact match.
 */
function assertConnectGrantCoversIntegration(packageId: string, caller: ConnectCaller): void {
  if (caller.grant.integrationId !== packageId) {
    logger.warn("integration credentials request rejected — not this connect run's integration", {
      connectId: caller.connectId,
      packageId,
      grantedIntegrationId: caller.grant.integrationId,
    });
    throw notFound(`Integration '${packageId}' is not the integration this connect run connects`);
  }
}

/**
 * What a connect run gets from `GET /internal/integration-credentials/*`:
 * nothing.
 *
 * This is not a degradation, it is the correct answer. A connect run exists to
 * MINT the credential that does not exist yet; the login secret it needs
 * travels in `CONNECT_LOGIN_JSON` and is substituted proxy-side, and the
 * session it captures is installed in-process by `runConnectLogin` →
 * `setSessionOutputs`. The sidecar calls this endpoint anyway because
 * `runConnectOnce` seeds the shared credentials Source from it before the
 * spawn and throws on any non-2xx — so the endpoint must answer, and an empty
 * payload is both what the flow needs and the least this token can be given.
 * Resolving the LIVE credential here would hand a plaintext secret to a path
 * that has no use for it.
 *
 * `200` + empty rather than `204`: the sidecar's success path is
 * `normalizeIntegrationCredentialsWire(await res.json())` — unconditional,
 * with no no-content branch — so a bodyless 2xx aborts boot exactly like a 4xx
 * (pinned in `sandbox/sidecar/test/integration-credentials-source.test.ts`,
 * "REQUIRES a JSON body on success"). A `204` would therefore need a matching
 * change in a separately built image the platform is version-locked to at
 * boot. It is not a narrower shape, only a differently broken one.
 */
const EMPTY_CREDENTIALS_WIRE = {
  auths: [] as const,
  deliveryPlans: {},
  expiresAtEpochMs: {},
};

/** The `auth_method` of a call a platform run's sidecar journals: its run token. */
const RUN_SIDECAR_AUTH_METHOD = "run_token";

export function createInternalRouter(ratePerMin = RUN_ROUTE_RATE_PER_MIN) {
  const router = new Hono<AppEnv>();

  // Rate limit all internal endpoints per run token and per concrete path
  // (`limiterPath` falls back to the path under a `*` pattern).
  router.use("/*", rateLimitByBearer(ratePerMin));

  /**
   * A connect run holds no stored credential: the platform has nothing for this connection yet,
   * which is the whole reason the run exists. Refusing explicitly beats letting it fall into
   * `verifyRunToken`'s "Run not found", which would name the wrong cause. The sidecar treats any
   * non-2xx here as "don't retry now", so this is a fail-closed no-op for it.
   */
  async function refuseConnectRun(c: Context, packageId: string): Promise<void> {
    const connect = await connectCallerOrNull(c);
    if (!connect) return;
    logger.warn("Stored-credential request refused for a connect run", {
      connectId: connect.connectId,
      packageId,
      path: c.req.path,
    });
    throw conflict(
      "connect_run_no_refresh",
      `A connect run holds no stored credential for '${packageId}' — its session is minted in-process by the login tool.`,
    );
  }

  /** `?credential_revision`, when present; anything but a revision is a 400. */
  function credentialRevisionQuery(c: Context): string | undefined {
    const raw = c.req.query("credential_revision");
    if (raw === undefined) return undefined;
    const parsed = credentialRevisionSchema.safeParse(raw);
    if (!parsed.success) {
      throw invalidRequest(
        "`credential_revision` must be the revision a credentials payload carried.",
        "credential_revision",
      );
    }
    return parsed.data;
  }

  /**
   * A terminal credential failure (410) is recorded on the run exactly once,
   * from whichever endpoint sees it. `resolveLiveIntegrationCredentials` has
   * already flagged the CONNECTION `needsReconnection` by the time it throws;
   * this stamps the RUN's `metadata.degraded_integrations[]` so the finished
   * run surfaces a reconnect banner instead of only the connection list doing
   * it. Both endpoints route through here: the boot GET can be terminal too
   * (undecryptable credentials), and a 410 the run never records is a failure
   * the user only discovers by re-reading the agent's transcript.
   */
  async function recordTerminalCredentialFailure(
    err: unknown,
    orgId: string,
    runId: string,
    packageId: string,
  ): Promise<void> {
    if (err instanceof ApiError && err.status === 410) {
      await recordRunDegradedIntegration(orgId, runId, packageId);
    }
  }

  // GET /internal/integration-credentials/:scope/:name
  // Sidecar-only. Returns the LIVE credential payload + per-auth HTTP
  // delivery plans for ONE connection the run bound to a LOCAL integration it
  // depends on: the sandbox runs local integrations alone, so the credentials of
  // any other source (remote MCP, the credential proxy's `api_call`) never leave
  // this process, whoever holds the run token.
  // OAuth tokens are refreshed proactively if within the lead window;
  // POST .../refresh forces a refresh regardless.
  //
  // A 2xx on the run path always carries a usable credential surface. Every state
  // where a credential was expected but could not be produced fails loud — 400
  // (see `requireBoundConnection`), 404 (the bound connection is gone), 409
  // `integration_auth_undeclared` (the pinned manifest version no longer
  // declares the connection's auth), 410 (dead credential, connection flagged),
  // 503 (credential under a key id the keyring lacks, connection NOT flagged).
  // The sidecar treats an empty payload as "no `delivery.http` auths, skip the
  // MITM listener", so answering 200-with-empty for any of those booted the run
  // with zero credentials and left the agent reporting a phantom upstream
  // outage.
  router.get(`/integration-credentials/${SCOPED_PACKAGE_ROUTE}`, async (c) => {
    const packageId = `${c.req.param("scope")}/${c.req.param("name")}`;
    // Connect-run branch — grant-authorised, empty payload. See
    // EMPTY_CREDENTIALS_WIRE for why "empty" is the answer and not a fallback.
    const connect = await connectCallerOrNull(c);
    if (connect) {
      assertConnectGrantCoversIntegration(packageId, connect);
      logger.info("Integration credentials delivered (connect run, empty)", {
        connectId: connect.connectId,
        packageId,
      });
      return c.json(serializeIntegrationCredentialsWire(EMPTY_CREDENTIALS_WIRE));
    }
    const { runId, run } = await verifyRunToken(c);
    await assertRunLocalIntegration(packageId, run, runId);
    const bound = requireRunBoundConnection(
      packageId,
      run,
      runId,
      c.req.query("connection_id"),
      "connection_id",
    );
    const actor: Actor | null = actorFromIds(run.userId, run.endUserId);
    let result;
    try {
      result = await resolveLiveIntegrationCredentials(packageId, {
        runId,
        orgId: run.orgId,
        spaceId: run.spaceId,
        agentPackageId: run.packageId,
        actor,
        connectionId: bound.connectionId,
        connectionSource: bound.source,
        resolvedIntegrationVersions: run.resolvedIntegrationVersions,
      });
    } catch (err) {
      await recordTerminalCredentialFailure(err, run.orgId, runId, packageId);
      throw err;
    }
    logger.info("Integration credentials delivered", {
      runId,
      packageId,
      connectionId: bound.connectionId,
      authCount: result.auths.length,
      deliveryPlanCount: Object.keys(result.deliveryPlans).length,
    });
    return c.json(serializeIntegrationCredentialsWire(result));
  });

  // POST /internal/integration-credentials/:scope/:name/refresh
  // Sidecar-only, on an upstream 401: force-refreshes that connection's credential (200), for
  // a local integration only, as the GET.
  // An auth with nothing to refresh (api_key, basic, unrefreshable OAuth) answers 502 below
  // the reconnect threshold and 410 once reached; a revoked refresh token is 410 at once.
  // A 410 has flagged the connection `needsReconnection`, is stamped onto the run, and
  // tells the sidecar not to retry.
  router.post(`/integration-credentials/${SCOPED_PACKAGE_ROUTE}/refresh`, async (c) => {
    const packageId = `${c.req.param("scope")}/${c.req.param("name")}`;
    await refuseConnectRun(c, packageId);
    const { runId, run } = await verifyRunToken(c);
    await assertRunLocalIntegration(packageId, run, runId);
    const bound = requireRunBoundConnection(
      packageId,
      run,
      runId,
      c.req.query("connection_id"),
      "connection_id",
    );
    const actor: Actor | null = actorFromIds(run.userId, run.endUserId);
    let result;
    try {
      result = await resolveLiveIntegrationCredentials(
        packageId,
        {
          runId,
          orgId: run.orgId,
          spaceId: run.spaceId,
          agentPackageId: run.packageId,
          actor,
          connectionId: bound.connectionId,
          connectionSource: bound.source,
          resolvedIntegrationVersions: run.resolvedIntegrationVersions,
        },
        {
          kind: "rejected",
          revision: credentialRevisionQuery(c) ?? null,
        },
      );
    } catch (err) {
      // 410 = the connection was flagged needsReconnection (terminal). Record
      // it on the run so the run-detail banner can surface it, then re-throw so
      // the sidecar sees the 410 and stops retrying.
      await recordTerminalCredentialFailure(err, run.orgId, runId, packageId);
      throw err;
    }
    logger.info("Integration credentials refreshed", {
      runId,
      packageId,
      connectionId: bound.connectionId,
      authCount: result.auths.length,
    });
    return c.json(serializeIntegrationCredentialsWire(result));
  });

  // POST /internal/integration-calls
  // Sidecar-only. Attribution reads the run's FROZEN snapshot alone, never the live agent or the
  // space's activation, so a call that left stays journaled when the run's integrations change.
  // Every record names a LOCAL integration the run froze: the sandbox runs those alone, so it
  // journals no call, ends no rejection streak and asks no scope for any other source's
  // connections, whose calls this process journals itself.
  router.post("/integration-calls", async (c) => {
    const { runId, run } = await verifyRunToken(c);
    const { calls } = await readJsonBody(c, integrationCallsBodySchema);
    const local = new Map<string, boolean>();
    for (const [i, call] of calls.entries()) {
      const id = call.integration_id;
      if (!local.has(id)) {
        const frozen = run.resolvedIntegrationVersions?.[id];
        local.set(id, frozen ? await isFrozenLocal(id, frozen) : false);
      }
      if (local.get(id)) continue;
      logger.warn("integration calls refused — not a local integration the run froze", {
        runId,
        integrationId: id,
      });
      throw invalidRequest(
        `This run resolved no local integration '${id}'.`,
        `calls[${i}].integration_id`,
      );
    }
    const connectionIds = calls.map((call, i) => {
      if (call.connection_id === null) return null;
      return requireRunBoundMember({
        runId,
        packageId: call.integration_id,
        connectionId: call.connection_id.toLowerCase(),
        bound: run.resolvedConnections?.[call.integration_id] ?? [],
        param: `calls[${i}].connection_id`,
      }).connectionId;
    });
    const actor = actorFromIds(run.userId, run.endUserId);
    if (!actor) {
      warnRunCallsNotJournaled(runId, calls.length);
      return c.body(null, 204);
    }
    // One statement that keeps the batch's order. A database fault answers 500, so the sidecar
    // retries the batch (`(run_id, call_id)` makes that safe).
    try {
      await insertConnectionCalls(
        calls.map((call, i) => ({
          orgId: run.orgId,
          spaceId: run.spaceId,
          connectionId: connectionIds[i] ?? null,
          integrationId: call.integration_id,
          actor,
          apiKeyId: run.apiKeyId,
          authMethod: RUN_SIDECAR_AUTH_METHOD,
          runId,
          chatSessionId: null,
          method: call.method,
          host: call.host,
          outcome: call.outcome,
          durationMs: call.duration_ms,
          mcp: call.mcp_method && {
            method: call.mcp_method,
            tool: { name: call.tool_name ?? null, error: call.tool_error ?? null },
          },
          // The batch's `Request-Id` is not the call's: a sidecar row has none.
          requestId: null,
          calledAt: new Date(call.called_at),
          callId: call.call_id,
        })),
      );
    } catch (err) {
      logger.error("integration calls not journaled — the insert failed", {
        runId,
        records: calls.length,
        error: getErrorMessage(err),
      });
      throw internalError();
    }
    // A record carrying `credential_revision` ends its connection's rejection streak.
    for (const [i, call] of calls.entries()) {
      const connectionId = connectionIds[i];
      if (call.credential_revision === undefined || !connectionId) continue;
      await clearReachableUpstreamRejections(
        connectionId,
        call.integration_id,
        { spaceId: run.spaceId, actor },
        call.credential_revision,
      );
    }
    for (const [i, call] of calls.entries()) {
      const connectionId = connectionIds[i];
      if (call.required_scopes === undefined || !connectionId) continue;
      await recordRequestedScopes(
        connectionId,
        call.integration_id,
        { spaceId: run.spaceId, actor },
        call.required_scopes,
        { orgId: run.orgId, id: runId },
      );
    }
    return c.body(null, 204);
  });

  // GET /internal/integration-bundle/:scope/:name[?version=]
  // Returns a LOCAL integration's own archive (manifest, INTEGRATION.md and the runnable server
  // payload `server.entry_point` is relative to); the sidecar fetches it before spawning a
  // runner. Authorised by the same Bearer run-token as the credentials surface; additionally
  // verifies the run's agent declares this integration, active in the run's space, and that it
  // is a local one — so a leaked run token can't enumerate arbitrary server source.
  //
  // WHICH bytes: the one version the run froze (`runs.resolved_integration_versions`). The
  // spawn spec names a published version in `server.version`, and `?version=` must equal it. A
  // system integration is served from the boot registry, and an integration the run froze on its
  // DRAFT (`dependency_overrides[id] = "draft"`) from the draft files; both carry no version, and
  // `?version=` is refused for them. A run with no frozen entry for the integration gets a 404.
  //
  // An ephemeral CONNECT run (`runAt: "link"` connect.tool login) reaches this endpoint too and
  // has no `runs` row and no agent to walk: it authorises against its launcher-published grant,
  // strictly narrower than the walk.
  router.get(`/integration-bundle/${SCOPED_PACKAGE_ROUTE}`, async (c) => {
    const integrationId = `${c.req.param("scope")}/${c.req.param("name")}`;
    const requestedVersion = c.req.query("version")?.trim() || undefined;
    const connect = await connectCallerOrNull(c);
    if (connect) {
      assertConnectGrantCoversIntegrationBundle(integrationId, requestedVersion, connect);
      return serveIntegrationBundle(integrationId, requestedVersion, connect.grant.orgId, {
        connectId: connect.connectId,
      });
    }
    const { runId, run } = await verifyRunToken(c);
    const frozen = await assertRunLocalIntegration(integrationId, run, runId);
    assertBundleVersionPermitted(
      integrationId,
      frozen.source === "version" ? frozen.version : null,
      requestedVersion,
      { runId },
    );
    return serveIntegrationBundle(integrationId, requestedVersion, run.orgId, { runId });
  });

  /**
   * Deliver an integration's archive. The "who may read what" decision has ALREADY happened
   * (`assertRunLocalIntegration` for a run token, the grant check for a connect token,
   * and `assertBundleVersionPermitted` for both), so the two callers cannot drift on version
   * pinning. `orgId` is the tenant scope: the version lookup binds it, and the draft's storage
   * key carries it.
   */
  async function serveIntegrationBundle(
    integrationId: string,
    version: string | undefined,
    orgId: string,
    caller: { runId: string } | { connectId: string },
  ): Promise<Response> {
    const sys = getSystemPackages().get(integrationId);
    if (sys?.zipBuffer) {
      logger.info("integration bundle delivered (system)", {
        ...caller,
        integrationId,
        bytes: sys.zipBuffer.length,
      });
      return new Response(Buffer.from(sys.zipBuffer), {
        status: 200,
        headers: { "Content-Type": "application/zip" },
      });
    }
    // No version: the run froze the draft (or a connect run found nothing published). The draft's
    // files are read at fetch time, so a draft edited after launch is served as edited.
    if (!version) return serveDraftIntegrationBundle(integrationId, orgId, caller);
    // Tenant scope on the VERSION lookup itself, the technique `resolvePublishedManifest` uses
    // on the same two tables: a pre-check on `packages` followed by an unfiltered version read
    // would be the TOCTOU this avoids.
    const [resolved] = await db
      .select({ version: packageVersions.version, integrity: packageVersions.integrity })
      .from(packageVersions)
      .innerJoin(packages, eq(packages.id, packageVersions.packageId))
      .where(
        and(
          eq(packageVersions.packageId, integrationId),
          eq(packageVersions.version, version),
          orgOrSystemFilter(orgId),
        ),
      )
      .limit(1);
    if (!resolved) {
      throw notFound(`Version '${version}' not found for '${integrationId}'`);
    }
    const bytes = await downloadVersionZipForExecution(
      integrationId,
      resolved.version,
      resolved.integrity,
    );
    if (!bytes) throw notFound(`Bundle bytes unavailable for '${integrationId}'`);
    logger.info("integration bundle delivered (storage)", {
      ...caller,
      integrationId,
      version: resolved.version,
      bytes: bytes.length,
    });
    return new Response(bytes, { status: 200, headers: { "Content-Type": "application/zip" } });
  }

  /** The draft files of an integration the org owns, zipped like a published archive. */
  async function serveDraftIntegrationBundle(
    integrationId: string,
    orgId: string,
    caller: { runId: string } | { connectId: string },
  ): Promise<Response> {
    const [row] = await db
      .select({
        id: packages.id,
        type: packages.type,
        orgId: packages.orgId,
        draftManifest: packages.draftManifest,
        draftContent: packages.draftContent,
      })
      .from(packages)
      .where(
        and(
          eq(packages.id, integrationId),
          eq(packages.type, "integration"),
          eq(packages.orgId, orgId),
        ),
      )
      .limit(1);
    if (!row) throw notFound(`Draft files unavailable for '${integrationId}'`);
    // The explorer's reader, so the archive carries the same DB-authoritative `manifest.json`
    // overlay every other draft reader sees — the one the spawn spec was built from.
    const { files } = await readPackageSnapshot(row, {
      kind: "draft",
      snapshotId: null,
      yanked: false,
    });
    const bytes = zipArtifact(files, 6);
    logger.info("integration bundle delivered (draft)", {
      ...caller,
      integrationId,
      bytes: bytes.length,
    });
    return new Response(Buffer.from(bytes), {
      status: 200,
      headers: { "Content-Type": "application/zip" },
    });
  }

  /**
   * The version `run` froze of `integrationId`, a local integration with a server that its agent
   * declares; a 404 otherwise. Every launch path freezes each declared integration
   * (`freezeRunSpawnDependencies`), so a missing entry is a run that never resolved it.
   */
  async function assertRunLocalIntegration(
    integrationId: string,
    run: {
      packageId: string;
      orgId: string;
      spaceId: string;
      versionRef: string | null;
      resolvedIntegrationVersions: ResolvedIntegrationVersionMap | null;
    },
    runId: string,
  ): Promise<ResolvedIntegrationVersionMap[string]> {
    const frozen = run.resolvedIntegrationVersions?.[integrationId];
    if (!frozen) {
      logger.warn("integration request rejected — run froze no version for it", {
        runId,
        integrationId,
      });
      throw notFound(`Run has no resolved version for '${integrationId}'`);
    }
    await assertRunDeclaresIntegration(integrationId, run, runId);
    if (!(await isFrozenLocal(integrationId, frozen))) {
      logger.warn("integration request rejected — not a local integration", {
        runId,
        integrationId,
      });
      throw notFound(`Integration '${integrationId}' is not a local integration with a server`);
    }
    return frozen;
  }

  return router;
}

/** Whether `integrationId`, read at the version a run froze, is a local integration with a server. */
async function isFrozenLocal(
  integrationId: string,
  frozen: ResolvedIntegrationVersionMap[string],
): Promise<boolean> {
  const res = await readIntegrationManifestForRun(integrationId, frozen);
  return res.ok && getLocalServer(res.manifest) !== null;
}
