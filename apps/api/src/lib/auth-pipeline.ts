// SPDX-License-Identifier: Apache-2.0

/**
 * Shared auth pipeline.
 *
 * Production (`apps/api/src/index.ts`) and the test harness
 * (`apps/api/test/helpers/app.ts`) previously inlined an identical auth
 * chain — Better Auth handler mount + skipAuth / skipOrgContext helpers +
 * module strategies → Bearer API key → session cookie middleware +
 * permission resolution for sessions. This module is the single source of
 * truth for that pipeline so the two callers cannot drift.
 *
 * The only thing that legitimately differs between prod and tests is *how*
 * the `publicPaths` set and the `authStrategies` array are collected
 * (prod reads from the module loader singleton, tests read from an
 * injected `extraModules` list). Callers collect them and pass them in.
 */

import type { Context, Hono } from "hono";
import type { AuthStrategy } from "@appstrate/core/module";
import { PRINCIPAL_KINDS } from "@appstrate/core/module";
import { parseBearer } from "@appstrate/core/bearer";
import { eq } from "drizzle-orm";
import { getAuth, runWithSocialOverrideScope } from "@appstrate/db/auth";
import { db } from "@appstrate/db/client";
import { organizations } from "@appstrate/db/schema";
import { API_KEY_PREFIX, validateApiKey } from "../services/api-keys.ts";
import { requireOrgContext } from "../middleware/org-context.ts";
import { requirePlatformRealm } from "../middleware/realm-guard.ts";
import { isEndUserInSpace } from "../services/end-users.ts";
import { ApiError, unauthorized } from "./errors.ts";
import {
  appendSetCookies,
  clearStaleAuthCookies,
  readSessionWithCookies,
  sessionRealmOf,
} from "./auth-cookies.ts";
import { authChallengeResponder } from "./auth-challenges.ts";
import { enforceResourceAudience } from "./protected-resources.ts";
import { mcpSpaceEndpointOf } from "./audiences.ts";
import { dispatchPin } from "./internal-dispatch.ts";
import { adoptViewAs, orgHalfFor, resolveViewAs, viewAsTransportGuard } from "./view-as.ts";
import { principalGrants } from "./principal-permissions.ts";
import { getApiKeyAllowedScopes, toScopeCeiling } from "./permissions.ts";
import { getClientIp, propagateRequestClientIp } from "./client-ip.ts";
import { skipAuth } from "./auth-paths.ts";
import { logger } from "./logger.ts";
import { withPublicAppOrigin } from "./public-url.ts";
import type { AppEnv, OrgRole } from "../types/index.ts";

interface AuthPipelineOptions {
  /**
   * Accessor for paths that bypass the auth middleware entirely.
   * Module-contributed public paths (e.g. a module's inbound webhook
   * endpoint, OIDC login page) are merged into this set by the caller.
   * Wrapped in a function so the
   * value is read at request time — in production the pipeline is wired
   * before `await boot()` finishes loading modules, so a snapshot at
   * wire-time would miss module contributions.
   */
  publicPaths: () => ReadonlySet<string>;
  /**
   * Accessor for module-contributed auth strategies, iterated in order.
   * The first strategy returning a non-null resolution claims the
   * request; if none match, the pipeline falls through to core Bearer
   * API key + session cookie auth. Also lazy for the same boot-order
   * reason as `publicPaths`.
   */
  authStrategies: () => readonly AuthStrategy[];
}

/**
 * Headers honored only under specific auth methods. Enforced once, centrally,
 * by the guard mounted in `applyAuthPipeline` — NOT per auth branch (the
 * per-branch checks drifted: cookie auth rejected `Appstrate-User` while the
 * module-strategy/OAuth branch silently ignored it).
 *
 * Headers NOT listed are deliberately left alone: per the HTTP robustness
 * principle (RFC 9110 §5.1) servers ignore unrecognized headers, and
 * blanket-rejecting unknown headers breaks proxies, tracing and middleboxes.
 * This guard only rejects a KNOWN header used under an auth method that cannot
 * honor it. Adding a new conditional header is one row here.
 */
const AUTH_CONDITIONAL_HEADERS: ReadonlyArray<{
  header: string;
  allowed: ReadonlySet<string>;
  code: string;
}> = [
  // `Appstrate-User` end-user impersonation is resolved only in the API-key
  // branch. Under any other auth method it has no effect, so reject it loudly
  // instead of silently ignoring it.
  { header: "Appstrate-User", allowed: new Set(["api_key"]), code: "header_not_allowed" },
];

/**
 * Better Auth's limiter answers `{ message }` under `X-Retry-After`, untyped; on the OAuth
 * endpoints it is restated as an RFC 6749 JSON error under `Retry-After`, with the
 * `temporarily_unavailable` code RFC 6749 §4.1.2.1 defines for the authorization endpoint.
 */
function oauthRateLimitResponse(path: string, res: Response): Response {
  const retryAfter = res.headers.get("X-Retry-After");
  if (res.status !== 429 || retryAfter === null || !path.startsWith("/api/auth/oauth2/")) {
    return res;
  }
  return Response.json(
    {
      error: "temporarily_unavailable",
      error_description: `Too many requests. Retry after ${retryAfter}s.`,
    },
    { status: 429, headers: { "Retry-After": retryAfter, "Cache-Control": "no-store" } },
  );
}

/**
 * Mount the Better Auth handler and install the full auth middleware chain
 * on the given Hono app. Behavior must stay byte-identical between the
 * production and test harness callers — any change here must preserve the
 * order: module strategies → Bearer API key → cookie session.
 */
export function applyAuthPipeline(app: Hono<AppEnv>, opts: AuthPipelineOptions): void {
  const { publicPaths, authStrategies } = opts;

  // Resource-server auth-challenge responder: attaches a registered
  // `WWW-Authenticate` to a 401/403 on a matching path (RFC 9728 §5.1 / MCP
  // spec). Mounted first so it wraps both the auth 401 and route 403 below.
  // Generic + no-op when nothing is registered.
  app.use("*", authChallengeResponder());

  // Mount Better Auth handler — handles signup, signin, session, etc.
  //
  // Device-flow shim: RFC 8628 §3.2 specifies
  // `application/x-www-form-urlencoded` as the required content type for
  // `/device/code`, but Better Auth's `better-call` router currently
  // accepts only JSON. We rewrite form-urlencoded bodies into JSON on
  // the fly so the server is tolerant of BOTH content types (RFC-compliant
  // clients succeed, older JSON-sending binaries keep working). The same
  // shim covers the Appstrate-specific `/cli/token` and `/cli/revoke`
  // endpoints. Tracked in
  // https://github.com/appstrate/appstrate/issues/166.
  app.on(["POST", "GET"], "/api/auth/*", async (c) => {
    // `CLIENT_IP_HEADER` is already on `c.req.raw` (the edge `clientIp()`
    // middleware), and both rewrites below copy the inbound headers, so the
    // address Better Auth reads survives them.
    const req = withPublicAppOrigin(await maybeTransformDeviceFlowFormBody(c.req.raw));
    const res = await runWithSocialOverrideScope(() => getAuth().handler(req));
    return oauthRateLimitResponse(c.req.path, res);
  });

  // Auth middleware: module strategies → Bearer API key → session cookie.
  app.use("*", async (c, next) => {
    if (skipAuth(c.req.path, publicPaths(), c.req.raw.headers)) return next();

    // Module-contributed auth strategies run first (first-match-wins).
    // Strategies MUST return `null` fast when the request does not match
    // their signature (e.g. a JWT strategy only claims `Bearer ey…`,
    // never `Bearer apst_…`). A strategy claiming every request would
    // shadow core API key auth — documented in `apps/api/src/modules/README.md`.
    const strategies = authStrategies();
    if (strategies.length > 0) {
      const strategyReq = {
        headers: c.req.raw.headers,
        method: c.req.method,
        path: c.req.path,
        request: c.req.raw,
      };
      for (const strategy of strategies) {
        const resolution = await strategy.authenticate(strategyReq);
        if (!resolution) continue;
        // A strategy that misdeclares its principal is a programming error, not
        // a client error: a plain `Error` (→ 500) rather than a default bucket.
        if (!(PRINCIPAL_KINDS as readonly string[]).includes(resolution.principalKind)) {
          throw new Error(
            `auth strategy '${strategy.id}' declares no principal kind (got ${JSON.stringify(resolution.principalKind)})`,
          );
        }
        if ((resolution.principalKind === "end_user") !== Boolean(resolution.endUser)) {
          throw new Error(
            `auth strategy '${strategy.id}': principal '${resolution.principalKind}' and endUser ${resolution.endUser ? "present" : "absent"} disagree`,
          );
        }
        // `AuthResolution` keeps the two ceilings apart; this holds a strategy the
        // compiler never saw to the same rule.
        if (
          resolution.deferOrgResolution
            ? resolution.orgRole !== undefined || resolution.permissions.length > 0
            : resolution.scopeCeiling !== undefined
        ) {
          throw new Error(
            `auth strategy '${strategy.id}': a deferred resolution declares its ceiling in scopeCeiling alone (no orgRole, no permissions), an inline one in permissions alone`,
          );
        }
        c.set("principalKind", resolution.principalKind);
        c.set("user", resolution.user);
        if (resolution.orgId !== undefined) {
          c.set("orgId", resolution.orgId);
          // A deferred resolution gets the organization's identity from org context.
          if (!resolution.deferOrgResolution) await setOrgIdentity(c, resolution.orgId);
        }
        if (resolution.orgRole !== undefined) c.set("orgRole", resolution.orgRole);
        // Before the permission write: `applyOrgPermissions` reads the persona.
        adoptViewAs(c, resolution.orgId, resolution.extra);
        // The strategy's list is the CEILING (a token's scope claim), not the
        // grant: with an org role the grant is the role's org set narrowed by
        // it, plus the space slice once `requireSpaceContext` runs. Written for
        // an EMPTY list too — an undefined `scopeCeiling` would later hand an
        // identity-only OIDC token the space preset's full set (RBAC spec §7.2).
        if (resolution.orgRole !== undefined) {
          const ceiling = toScopeCeiling(resolution.permissions);
          c.set("scopeCeiling", ceiling);
          c.set(
            "permissions",
            applyOrgPermissions(c, resolution.orgRole, await principalGrants(c, resolution.orgId)),
          );
        } else if (!resolution.deferOrgResolution) {
          // No org role and not deferring: the strategy's list IS the whole
          // answer (an OIDC end-user token's fixed allowlist), empty included.
          const ceiling = toScopeCeiling(resolution.permissions);
          c.set("scopeCeiling", ceiling);
          c.set("permissions", new Set(ceiling));
        } else if (resolution.scopeCeiling !== undefined) {
          // Deferring: the grant arrives with the org role the org-context
          // middleware resolves, under the ceiling the strategy declared.
          c.set("scopeCeiling", toScopeCeiling(resolution.scopeCeiling));
        }
        // Deferring without a declared ceiling writes NONE: the OIDC instance
        // token (CLI as the full user) picks its org via `X-Org-Id` like a
        // cookie session. A strategy meaning "nothing" must not defer.
        c.set("authMethod", resolution.authMethod);
        if (resolution.spaceId !== undefined) {
          c.set("spaceId", resolution.spaceId);
          c.set("credentialSpaceId", resolution.spaceId);
        }
        if (resolution.spaceIds !== undefined) {
          c.set("credentialSpaceIds", resolution.spaceIds);
          if (resolution.spaceIdsRestricted === false) c.set("credentialSpaceIdsRestricted", false);
        }
        if (resolution.endUser) {
          c.set("endUser", resolution.endUser);
        }
        if (resolution.deferOrgResolution) {
          c.set("deferOrgResolution", true);
        }
        // Declared capabilities of a server-minted bearer. The bearer-only proxy gates
        // read these instead of matching a module's auth-method id: the credential
        // proxy `serverMinted`, the LLM proxy `firstPartyLoopback`. See lib/bearer-only.ts.
        if (resolution.serverMinted) c.set("serverMinted", true);
        if (resolution.firstPartyLoopback) c.set("firstPartyLoopback", true);
        if (resolution.extra && Object.keys(resolution.extra).length > 0) {
          // Strategy-specific opaque metadata. Consumers cast to the
          // shape they expect — keeping it untyped here avoids dragging
          // every strategy's extension keys into core types.
          c.set("authExtra", resolution.extra);
        }
        return next();
      }
    }

    // Try Bearer API key
    const rawKey = parseBearer(c.req.header("Authorization"));
    if (rawKey?.startsWith(API_KEY_PREFIX)) {
      const keyInfo = await validateApiKey(rawKey);
      if (!keyInfo) {
        throw unauthorized("Invalid or expired API key");
      }
      c.set("user", { id: keyInfo.userId, email: keyInfo.email, name: keyInfo.name });
      c.set("orgId", keyInfo.orgId);
      c.set("orgSlug", keyInfo.orgSlug);
      c.set("orgName", keyInfo.orgName);
      c.set("orgRole", keyInfo.creatorRole);
      // The key's scopes are the ceiling; the grant is the creator's live
      // authority narrowed by them. The space half arrives in
      // `requireSpaceContext` from the CREATOR's membership (RBAC spec §7.1).
      const keyCeiling = toScopeCeiling(keyInfo.scopes);
      c.set("scopeCeiling", keyCeiling);
      c.set("permissions", applyOrgPermissions(c, keyInfo.creatorRole));
      c.set("authMethod", "api_key");
      c.set("principalKind", "delegate");
      c.set("apiKeyId", keyInfo.keyId);
      c.set("spaceId", keyInfo.spaceId);
      c.set("credentialSpaceId", keyInfo.spaceId);

      // Appstrate-User header: resolve end-user context (API key only)
      const targetEndUserId = c.req.header("Appstrate-User");
      if (targetEndUserId) {
        if (!targetEndUserId.startsWith("eu_")) {
          throw new ApiError({
            status: 400,
            code: "invalid_end_user_id",
            title: "Invalid End-User ID",
            detail: `Appstrate-User header must be an end-user ID with 'eu_' prefix, got '${targetEndUserId}'`,
            param: "Appstrate-User",
          });
        }
        const endUser = await isEndUserInSpace(keyInfo.spaceId, targetEndUserId);
        if (!endUser) {
          throw new ApiError({
            status: 403,
            code: "invalid_end_user",
            title: "Invalid End-User",
            detail: `End-user '${targetEndUserId}' does not exist or does not belong to this space`,
            param: "Appstrate-User",
          });
        }
        logger.info("Appstrate-User end-user context", {
          requestId: c.get("requestId"),
          apiKeyId: keyInfo.keyId,
          authenticatedMember: keyInfo.userId,
          endUserId: endUser.id,
          spaceId: endUser.spaceId,
          method: c.req.method,
          path: c.req.path,
          ip: getClientIp(c),
          userAgent: c.req.header("user-agent") || "unknown",
        });
        c.set("endUser", endUser);
        // An impersonated end-user is an outsider, not the key's delegation.
        c.set("principalKind", "end_user");
      }

      return next();
    }

    // Fallback: Better Auth session — from the presented bearer, else the cookie
    const { session, setCookies, viaBearer } = await readSessionWithCookies(c);
    if (!session?.user) {
      // Bury the stale BA cookie before bouncing the request. Without this,
      // a cookie left behind by a redeploy (rotated `BETTER_AUTH_SECRET`,
      // wiped `session` rows, …) keeps re-arriving on every subsequent
      // request and the SPA loops between `/login` and `/auth/callback`
      // with no surfaceable error. Never when a bearer failed: the cookie
      // was not the credential judged, and may be a live session.
      if (!viaBearer) clearStaleAuthCookies(c);
      throw unauthorized("Invalid or missing session");
    }

    // Appstrate-User rejection under cookie auth is enforced centrally by the
    // auth-conditional header guard below (see AUTH_CONDITIONAL_HEADERS), so it
    // cannot drift per-branch.

    c.set("user", {
      id: session.user.id,
      email: session.user.email ?? "",
      name: session.user.name ?? "",
    });
    c.set("authMethod", "session");
    c.set("principalKind", "user");
    // Resolve the user's realm so the realm guard middleware below can
    // reject cookie sessions minted for a non-platform audience (OIDC
    // end-users) from hitting platform routes. The realm is denormalized
    // onto the session row at create time (`databaseHooks.session.create
    // .before` + `session.additionalFields.realm` in packages/db/src/
    // auth.ts), so `getSession` returns it with the declared additionalField
    // — read it from there instead of re-querying the user table on every
    // session-backed request.
    //
    // `cookieCache` is an operator knob
    // (`AUTH_SESSION_COOKIE_CACHE_SECONDS`, `packages/db/src/auth.ts`),
    // defaulting to off. Nothing here depends on which way it is set — the
    // cached cookie carries the same declared fields — and the fallback
    // below is what keeps the read correct either way.
    //
    // Fall back to the user-table lookup only
    // when the field is absent (sessions created before the
    // denormalization shipped, or a BA version stripping undeclared
    // output fields) so audience enforcement never silently degrades.
    const sessionRealm = await sessionRealmOf(session);
    if (sessionRealm !== undefined) c.set("sessionRealm", sessionRealm);

    // After `next()`, so the cookie also lands on a hand-built response.
    try {
      await next();
    } finally {
      appendSetCookies(c, setCookies);
    }
  });

  // Auth-conditional header policy (see AUTH_CONDITIONAL_HEADERS). A known
  // header that is only meaningful under certain auth methods is rejected with
  // 400 when presented under any other — replacing the previous per-branch
  // checks that drifted. Runs after the auth middleware has resolved
  // `authMethod`, only for authenticated requests. Unlisted headers untouched.
  app.use("*", async (c, next) => {
    if (skipAuth(c.req.path, publicPaths(), c.req.raw.headers)) return next();
    if (!c.get("user")) return next();
    const authMethod = c.get("authMethod");
    for (const { header, allowed, code } of AUTH_CONDITIONAL_HEADERS) {
      if (c.req.header(header) && (!authMethod || !allowed.has(authMethod))) {
        throw new ApiError({
          status: 400,
          code,
          title: "Header Not Allowed",
          detail: `${header} is only supported with ${[...allowed].join(", ")} auth, not ${authMethod ?? "this"} authentication.`,
          param: header,
        });
      }
    }
    return next();
  });

  // Role-preview eligibility + the `X-View-As-Active` marker: a header the
  // transport cannot honour is refused before any org is resolved.
  const viewAsGuard = viewAsTransportGuard();
  app.use("*", async (c, next) => {
    if (skipAuth(c.req.path, publicPaths(), c.req.raw.headers)) return next();
    if (!c.get("user")) return next();
    return viewAsGuard(c, next);
  });

  // Realm guard: reject BA cookie sessions belonging to a non-platform
  // audience (OIDC end-users) from hitting platform routes. Runs after
  // the auth middleware has resolved the session and set `sessionRealm`,
  // but before org-context + permission resolution (both of which are
  // meaningless for end-user sessions). OIDC/BA paths are exempt — see
  // `requirePlatformRealm` for the allowlist rationale.
  const realmGuard = requirePlatformRealm();
  app.use("*", async (c, next) => {
    if (skipAuth(c.req.path, publicPaths(), c.req.raw.headers)) return next();
    if (!c.get("user")) return next();
    return realmGuard(c, next);
  });

  // RFC 8707 audience confinement for OAuth bearer tokens. A token bound to a
  // protected resource (e.g. `/api/mcp/o/:org`) must be presented to that resource and
  // may not be replayed elsewhere — see `protected-resources.ts`. Runs after
  // auth (needs `authExtra.tokenAudiences`) but before org-context/permission
  // resolution, so an audience-mismatched token is rejected before any
  // resource work. No-op for cookie/API-key callers (no token audience) and
  // when no resource is registered.
  const resourceAudienceGuard = enforceResourceAudience();
  app.use("*", async (c, next) => {
    if (skipAuth(c.req.path, publicPaths(), c.req.raw.headers)) return next();
    if (!c.get("user")) return next();
    return resourceAudienceGuard(c, next);
  });

  // The space-pinned MCP endpoint confines the request to its space, whatever credential reaches
  // it. Before org context: the ceiling it narrows is the one org context applies.
  app.use("*", async (c, next) => {
    if (skipAuth(c.req.path, publicPaths(), c.req.raw.headers)) return next();
    if (!c.get("user")) return next();
    await confineToEndpointSpace(c);
    return next();
  });

  // Org context middleware: require X-Org-Id for org-scoped /api/* routes.
  app.use("*", async (c, next) => {
    const path = c.req.path;
    if (skipAuth(path, publicPaths(), c.req.raw.headers)) return next();
    if (!c.get("user")) return next();
    // Non-session auth (API key, module strategies) already resolved orgId
    // and permissions inline. Session auth and strategies that set
    // `deferOrgResolution` defer org resolution to the X-Org-Id middleware.
    const method = c.get("authMethod");
    if (method !== "session" && !c.get("deferOrgResolution")) return next();
    if (skipOrgContext(path)) return next();
    return requireOrgContext()(c, next);
  });

  // Permission resolution for session auth (after org context sets orgRole).
  app.use("*", async (c, next) => {
    // Non-session auth methods set permissions inline — skip derivation.
    // Strategies with `deferOrgResolution` also defer permission resolution
    // until after org-context sets orgRole (same as session auth).
    const authMethod = c.get("authMethod");
    if (authMethod !== "session" && !c.get("deferOrgResolution")) return next();
    const orgRole = c.get("orgRole");
    if (orgRole) {
      // Preview eligibility is judged against the REAL org role, before the write.
      await resolveViewAs(c, c.get("orgId"), orgRole);
      // Eligibility is the declared kind — `principalGrants` decides; this
      // middleware only covers the late-resolving population.
      const granted = await principalGrants(c, c.get("orgId"));
      c.set("permissions", applyOrgPermissions(c, orgRole, granted));
    }
    return next();
  });
}

/**
 * The space-pinned MCP endpoint (`/api/mcp/o/:org/s/:space`) and its in-process dispatches
 * (`DispatchPin.endpoint`) confine the request as a token minted for that space is confined (the
 * oidc strategy): bound to the endpoint's org and pinned to its space, under the API-key scope
 * allowlist, so org-level reads and writes are refused, other spaces cannot be named, and the
 * caller's other orgs and spaces are not listed. Whatever the credential: a token bound to the
 * organization, a session. A credential already pinned keeps its pin, and the endpoint refuses one
 * pinned to another space.
 */
async function confineToEndpointSpace(c: Context<AppEnv>): Promise<void> {
  if (c.get("credentialSpaceId") !== undefined) return;
  const dispatch = dispatchPin(c);
  const endpoint = dispatch
    ? dispatch.endpoint && { orgId: dispatch.endpoint.orgId, spaceId: dispatch.spaceId }
    : mcpSpaceEndpointOf(c.req.path);
  if (!endpoint) return;
  if (c.get("orgId") === undefined) c.set("orgId", endpoint.orgId);
  c.set("credentialSpaceId", endpoint.spaceId);
  c.set("spaceId", endpoint.spaceId);
  const keyScopes = getApiKeyAllowedScopes();
  const ceiling = c.get("scopeCeiling");
  c.set(
    "scopeCeiling",
    toScopeCeiling(ceiling ? [...ceiling].filter((p) => keyScopes.has(p)) : keyScopes),
  );
  // A credential resolved inline holds an org set computed under the wider ceiling; any other
  // gets its set from org context, below.
  const orgRole = c.get("orgRole");
  if (orgRole !== undefined && c.get("authMethod") !== "session" && !c.get("deferOrgResolution")) {
    c.set("permissions", applyOrgPermissions(c, orgRole, await principalGrants(c, c.get("orgId"))));
  }
}

/**
 * Write `orgPermissions` and return the org-level effective set (persona and
 * ceiling applied, via `orgHalfFor`). Principal grants go into `orgPermissions`
 * rather than the returned set: `requireSpaceContext` re-derives `permissions`
 * from that key.
 */
function applyOrgPermissions(
  c: Context<AppEnv>,
  role: OrgRole,
  principal?: ReadonlySet<string>,
): Set<string> {
  const { orgPermissions, effective } = orgHalfFor(c, c.get("orgId"), role, principal);
  c.set("orgPermissions", orgPermissions);
  return effective;
}

/**
 * Device-flow + CLI-token content-type shim.
 *
 * RFC 8628 specifies `application/x-www-form-urlencoded` at `/device/code`;
 * the 2.x CLI extends that convention to the `/cli/token`
 * and `/cli/revoke` endpoints it polls. Better Auth's `better-call` router
 * only accepts JSON, so if the incoming request targets any of those paths
 * with a form-urlencoded body we parse the body, rewrite it as JSON, and
 * return a fresh Request with `Content-Type: application/json`. All other
 * requests (including the existing JSON clients used by the integration
 * test suite) pass through unchanged.
 *
 * Exported for unit testing — the transform has no side effects.
 */
const FORM_TO_JSON_PATHS = new Set([
  "/api/auth/device/code",
  // The 2.x CLI polls these endpoints with form-urlencoded
  // bodies for protocol parity with the RFC 8628 endpoint above. Without
  // this shim entry, every real CLI login hits `/api/auth/cli/token` with
  // a form body that better-call refuses — the integration tests pass
  // only because they POST JSON directly via `app.request`.
  "/api/auth/cli/token",
  "/api/auth/cli/revoke",
]);

export async function maybeTransformDeviceFlowFormBody(req: Request): Promise<Request> {
  if (req.method !== "POST") return req;
  const url = new URL(req.url);
  if (!FORM_TO_JSON_PATHS.has(url.pathname)) {
    return req;
  }
  const contentType = req.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("application/x-www-form-urlencoded")) {
    return req;
  }
  const raw = await req.text();
  const params = new URLSearchParams(raw);
  const body: Record<string, string> = {};
  for (const [key, value] of params.entries()) body[key] = value;
  const headers = new Headers(req.headers);
  headers.set("content-type", "application/json");
  // Let fetch/BA recompute the length from the new body.
  headers.delete("content-length");
  const replacement = new Request(req.url, {
    method: req.method,
    headers,
    body: JSON.stringify(body),
    // Preserve non-body fields. Request has no `duplex` reflection, but we
    // already consumed the original body so the replacement is a complete
    // new request — no streaming to preserve.
  });
  // Carry the client IP across the Request reconstruction. The IP store
  // is keyed by Request identity (WeakMap), so without this propagation
  // downstream lookups in BA plugin endpoints would fall back to
  // `"unknown"` for every form-encoded device-flow request.
  propagateRequestClientIp(req, replacement);
  return replacement;
}

/** Paths that need auth but not org-context (user-scoped or self-resolving). */
function skipOrgContext(path: string): boolean {
  if (path === "/api/orgs" || path === "/api/orgs/") return true; // list/create orgs
  if (path.startsWith("/api/orgs/")) return true; // /api/orgs/:id/* handle their own auth
  if (path === "/api/profile" || path === "/api/profile/") return true;
  // Same user-scoped rationale as `/api/profile` — setting a password is an
  // account operation, not an org operation.
  if (path === "/api/profile/password" || path === "/api/profile/password/") return true;
  if (path === "/api/welcome/setup") return true;
  // `/api/me/orgs` is the prerequisite to picking an org and setting
  // `X-Org-Id` — it cannot itself depend on org context being already
  // resolved. Other `/api/me/*` routes (e.g. `/api/me/integration-pins`) DO
  // require org context and are intentionally not listed here.
  if (path === "/api/me/orgs" || path === "/api/me/orgs/") return true;
  // `/api/me/invitations` lists what the caller may join, and `…/:id/accept` and `…/:id/decline`
  // answer one: they belong to the account and cross organizations, so no
  // `X-Org-Id` selects them.
  if (/^\/api\/me\/invitations(\/[^/]+\/(accept|decline))?\/?$/.test(path)) return true;
  // `/api/me/connections` is the unified user-scope connection view: it
  // crosses orgs/spaces by design, so requiring `X-Org-Id` would be
  // both wrong (no single org represents the caller's full inventory) and
  // user-hostile (would force the SPA to pick one before showing the list).
  if (path === "/api/me/connections" || path === "/api/me/connections/") return true;
  // `/api/me/connections/:id`, its `access` and `shares/:spaceId` act on
  // one of the caller's own rows and take the org from the row itself.
  if (/^\/api\/me\/connections\/[^/]+(\/(access|shares\/[^/]+))?\/?$/.test(path)) return true;
  // Instance-wide operator routes: an operator may belong to no organization.
  // Listed by exact family, so a new `/api/admin/*` route stays org-gated
  // until it is added here with a guard of its own.
  if (/^\/api\/admin\/storage-deletion-jobs(\/|$)/.test(path)) return true;
  return false;
}

/**
 * The organization's slug and name, for a principal resolved inline: org context, which sets
 * them for a session or a deferred resolution, does not run for it.
 */
async function setOrgIdentity(c: Context<AppEnv>, orgId: string): Promise<void> {
  const [org] = await db
    .select({ slug: organizations.slug, name: organizations.name })
    .from(organizations)
    .where(eq(organizations.id, orgId))
    .limit(1);
  if (!org) throw unauthorized("The credential's organization no longer exists");
  c.set("orgSlug", org.slug);
  c.set("orgName", org.name);
}
