// SPDX-License-Identifier: Apache-2.0

/**
 * Credential-proxy core — shared server-side logic for substituting
 * integration credentials into agent-generated requests and forwarding the
 * result upstream.
 *
 * Consumed by the `/api/credential-proxy/proxy` public endpoint, used
 * from outside Appstrate to reach the space's integrations: by a remote
 * runner (CLI, GitHub Action, third-party agent) for the run it executes
 * (`X-Run-Id`), or outside any run. Which
 * of the two a caller may take is `access.ts`'s rule.
 *
 * Credentials are resolved from `integration_connections` (the same
 * machinery behind the sidecar's `/internal/integration-credentials/*`
 * surface) via {@link resolveIntegrationProxyCredentials}.
 *
 * The CLI resolver sources its credentials elsewhere; both run the call through
 * `runApiCall` (`@appstrate/afps-runtime`).
 *
 * The module deliberately does NOT implement rate-limiting, authz, or
 * audit logging — those are the caller's responsibility. This function
 * assumes it has already been authorised to issue a call against
 * (spaceId, integrationId) and focuses purely on the mechanics.
 */

import { applyInjectedCredentialHeaderToHeaders } from "@appstrate/connect";
import {
  buildInjectedCredentialHeader,
  credentialCarryingHeader,
} from "@appstrate/connect/proxy-primitives";
import {
  apiMethodAllowed,
  apiOverrideHeader,
  apiUrlAllowed,
  apiUrlNamesMethod,
  describeApiAccess,
} from "@appstrate/core/api-access";
import {
  classifyApiCallFailure,
  cookieScope,
  credentialUnusableMessage,
  mayHaveReachedUpstream,
  runApiCall,
  templateHost,
  templateTarget,
  type CookieJar,
} from "@appstrate/afps-runtime/resolvers";
import type { HostResolver } from "@appstrate/core/ssrf";
import { upstreamProxyAddress, type UpstreamProxy } from "@appstrate/afps-shared/upstream-proxy";
import { targetsMcpEndpoint, type McpEndpoint } from "@appstrate/core/mcp-endpoint";
import { isAllowedInternalIdpHost } from "@appstrate/connect";
import type { Actor } from "../../lib/actor.ts";
import { logger } from "../../lib/logger.ts";
import { EncryptionKeyUnavailableError } from "../../lib/stored-credential.ts";
import { getErrorMessage } from "@appstrate/core/errors";
import { upstreamFailureDetail, type ProxyProblemCode } from "../../lib/proxy-status.ts";
import {
  resolveIntegrationProxyCredentials,
  forceRefreshIntegrationProxyCredentials,
  type ForcedRefreshResult,
  IntegrationCredentialNotFoundError,
  type ProxyCallPath,
} from "./integration-resolver.ts";
import type { CredentialStatus } from "../../lib/credential-status-header.ts";
import { remoteMcpEndpointNotProxied } from "../integration-tool-catalog.ts";
import {
  clearUpstreamRejections,
  recordRequestedScopes,
  type ConnectionNaming,
} from "../integration-connections.ts";
import { requiredScopesFromChallenge } from "@appstrate/core/www-authenticate";

/**
 * Minimal async cookie-jar shape consumed by {@link proxyCall}. The full
 * store implementation lives in `infra/cookie-jar/`; we only depend on the
 * narrow contract here so the core stays free of infra imports.
 */
export interface CookieJarAdapter {
  get(sessionId: string, connectionId: string): Promise<CookieJar>;
  set(sessionId: string, connectionId: string, jar: CookieJar, ttlSeconds: number): Promise<void>;
}

type ProxyCallInput = {
  /** Org of the space — scopes the published integration version the call reads. */
  orgId: string;
  /** Space that owns the credentials. */
  spaceId: string;
  /**
   * Actor whose `integration_connections` row is decrypted. End-user
   * impersonation (`Appstrate-User`) yields an `end_user` actor; dashboard
   * / CLI-JWT / API-key callers yield a `user` actor.
   */
  actor: Actor;
  /**
   * Optional `integration_connections` id pin (from the `X-Connection-Id`
   * header). When set, narrows to that specific connection: a member of the
   * run's bound set, or outside a run one the caller reaches.
   */
  connectionId?: string;
  /** How the caller names `connectionId`; the header when omitted. */
  connectionNaming?: ConnectionNaming;
  /** The call is the remote MCP transport itself; what that changes is on `ResolveIntegrationProxyInput` (`integration-resolver.ts`). */
  mcpTransport?: true;
  /** A streamed upload (the `api_upload` door), as `ResolveIntegrationProxyInput` documents it. */
  upload?: true;

  /** Scoped integration package name (e.g. `@afps/gmail`). */
  integrationId: string;

  /** Upstream HTTP method. */
  method: string;
  /** Upstream URL — validated against the integration's `authorizedUris`. */
  target: string;
  /**
   * Headers forwarded to upstream. Each `{{field}}` takes its credential field,
   * encoded for its place; the proxy adds the credential header (e.g.
   * `Authorization`) server-side.
   */
  headers?: Record<string, string>;
  /**
   * Optional request body. String bodies have `{{field}}` placeholders
   * substituted when `substituteBody` is true, each value encoded for the
   * body's `Content-Type`. A `ReadableStream` is
   * forwarded verbatim (streaming upload path — no substitution possible,
   * no 401-retry). When a `ReadableStream` body is provided and the
   * upstream returns 401 after using the platform credential, the result
   * carries `authRefreshed: true` when the forced refresh served a credential
   * to retry with (only the verdict otherwise), and the
   * response is passed through as-is — the caller must replay the next
   * request with a fresh body. An explicitly allowed caller override is never
   * attributed to the platform credential and therefore is not refreshed.
   */
  body?: string | Uint8Array | ReadableStream<Uint8Array> | null;
  /** A stream body's byte length from the request's own framing; omitted = sent chunked. */
  bodyLength?: number;
  /**
   * The instance's egress proxy (`PROXY_URL`), for a call a run makes: every hop leaves through it
   * (Bun's `fetch` `proxy`), its credentials sent as `Proxy-Authorization`, never in a URL. The
   * SSRF check still resolves and checks the target; only the pin to the resolved address is
   * dropped, the proxy resolving the name itself. A `407` is the proxy's refusal, answered as a
   * transport failure. A host the platform's own `NO_PROXY` lists leaves direct (Bun's rule).
   */
  upstreamProxy?: UpstreamProxy | null;
  substituteBody?: boolean;
  /**
   * Headers go as written, no `{{field}}` substituted (the credential header is still injected).
   * For a caller relaying another party's values, such as a protocol client echoing what the
   * upstream sent it, which must never name a credential field.
   */
  literalHeaders?: true;

  /**
   * Cookie jar store — read before the upstream call, written after.
   * Pass `undefined` to disable cookie persistence for this call. The
   * store abstraction is async so Redis-backed implementations can be
   * used transparently.
   */
  cookieJar?: CookieJarAdapter;
  /**
   * Jar lookup key (usually `sessionId`). Combined with the resolved connection id, so two
   * connections driven by one session never share cookies.
   */
  jarSessionId?: string;
  /** TTL applied on each write. Required when `cookieJar` is provided. */
  cookieJarTtlSeconds?: number;

  /**
   * Cap (bytes) on the upstream response body streamed back to the caller.
   * When the upstream sends more than this, the stream is truncated at the
   * boundary and `truncated: true` is set on the result. Undefined or 0
   * means no cap — the full response passes through.
   */
  maxResponseBytes?: number;

  /** Cancels the upstream exchange (each hop, and the 401 replay). */
  signal?: AbortSignal;

  /**
   * Transport override (tests, and a run's exchange with this instance's own MCP endpoint, served
   * in-process): keeps every per-hop guard, disables the address pin.
   */
  fetch?: typeof fetch;
  resolveHost?: HostResolver;
} & ProxyCallPath;

interface ProxyCallResult {
  /** The `integration_connections` row whose credential the call carried. */
  connectionId: string;
  /** The target's host as its template names it: what a message about the upstream echoes. */
  redactedHost: string;
  status: number;
  headers: Headers;
  body: ReadableStream<Uint8Array> | null;
  /** True when the proxy had to truncate the response body. */
  truncated?: boolean;
  /**
   * True when the upstream returned 401 on a streaming-upload call and the
   * forced refresh served a credential to retry with (never with `credential`). The body cannot be replayed
   * so the caller must surface this flag to the client and let it retry
   * with a fresh body stream.
   */
  authRefreshed?: boolean;
  /**
   * On a relayed 401 only: what the forced refresh concluded about the rejected credential it
   * left in place (the route's `X-Appstrate-Credential-Status`). Absent when no refresh was
   * tried, or when it served a credential to retry with.
   */
  credential?: CredentialStatus;
}

/**
 * A call the proxy answered itself. The route reflects `message` to the caller and logs it, so
 * it MUST NEVER contain a substituted credential value — build it from redacted hosts only.
 * `connectionId` is set once the connection's credential may have left (a failure after dispatch).
 */
export class ProxyCallError extends Error {
  constructor(
    readonly code: ProxyProblemCode,
    message: string,
    readonly connectionId?: string,
    /** A request may have reached the upstream; with a connection, its credential with it. */
    readonly sent: boolean = connectionId !== undefined,
  ) {
    super(message);
    this.name = "ProxyCallError";
  }
}

/** A key missing from the keyring is the proxy's own 503, never a relayed upstream 401. */
function rethrowKeyUnavailable(err: unknown, connectionId?: string): void {
  if (err instanceof EncryptionKeyUnavailableError) {
    throw new ProxyCallError("encryption_key_unavailable", err.message, connectionId);
  }
}

function logRefreshFault(err: unknown, integrationId: string, connectionId: string): void {
  logger.error("credential-proxy: recovering from a 401 failed — relaying the 401", {
    integrationId,
    connectionId,
    error: getErrorMessage(err),
  });
}

/** A forced refresh's verdict, for the 401 it judged: a verdict means no replay was made. */
function credentialOf(forced: ForcedRefreshResult): { credential?: CredentialStatus } {
  return forced?.kind === "verdict" ? { credential: forced.credential } : {};
}

/**
 * Execute one authenticated proxy call. Credentials never leak into the
 * caller's response — the only thing that crosses the boundary is the
 * upstream response headers + body, streamed back as-is.
 */
export async function proxyCall(input: ProxyCallInput): Promise<ProxyCallResult> {
  // The agent's limit, for a run's calls. Method and headers are judged here, before any
  // credential is read; the URL once rendered, on the target and every redirect hop.
  const access = input.run && !input.mcpTransport ? await input.run.apiAccess() : undefined;
  const limitRefusal = (what: string, connectionId?: string) =>
    new ProxyCallError(
      "api_access_refused",
      `Integration ${input.integrationId}: this agent's api_call ${describeApiAccess(access!)}; ${what}`,
      connectionId,
    );
  if (access) {
    if (!apiMethodAllowed(access, input.method)) {
      throw limitRefusal(`${input.method.toUpperCase()} refused`);
    }
    const override = apiOverrideHeader(access, Object.keys(input.headers ?? {}));
    if (override) throw limitRefusal(`the ${override} header is refused`);
  }

  const selection = {
    integrationId: input.integrationId,
    orgId: input.orgId,
    spaceId: input.spaceId,
    actor: input.actor,
    ...(input.connectionId ? { connectionId: input.connectionId } : {}),
    ...(input.connectionNaming ? { connectionNaming: input.connectionNaming } : {}),
    ...(input.mcpTransport ? { mcpTransport: true as const } : {}),
    ...(input.upload ? { upload: true as const } : {}),
    ...(input.run
      ? { run: input.run }
      : { reach: input.reach, ...(input.version ? { version: input.version } : {}) }),
  };
  let resolved;
  let declaredUris: readonly string[];
  // Both 401-refresh paths NAME the connection the call used: a new selection could pick another.
  let refreshSelection;
  let connectionId: string;
  let credentialRevision: string;
  let rejectionStreak: number;
  let remoteMcp: McpEndpoint | null;
  try {
    const result = await resolveIntegrationProxyCredentials(selection);
    resolved = result.payload;
    declaredUris = result.declaredUris;
    connectionId = result.connectionId;
    credentialRevision = result.credentialRevision;
    rejectionStreak = result.rejectionStreak;
    remoteMcp = result.remoteMcp;
    refreshSelection = { ...selection, connectionId };
  } catch (err) {
    if (err instanceof IntegrationCredentialNotFoundError) {
      throw new ProxyCallError("credential_not_found", err.message);
    }
    rethrowKeyUnavailable(err);
    throw err;
  }

  const literal = input.literalHeaders === true;
  const isStreamBody = input.body instanceof ReadableStream;
  const jarStore = input.cookieJar;
  const jarSessionId = input.jarSessionId;
  const jarTtl = input.cookieJarTtlSeconds;
  // The hosts the jar shares cookies across, as the sequence derived them from the URL policy.
  let literalAllowlist: readonly string[] | null = null;
  // guardedFetch composes every hop's Cookie from this snapshot and captures every hop's
  // Set-Cookie into it; `captured` is replayed over a fresh read at the end, at its receipt time.
  const captured: Array<[string, string[], number]> = [];
  // The forced refresh of a 401, if one ran: its verdict, when it has one, annotates that 401.
  let forced: ForcedRefreshResult = null;

  // Re-read first: narrows (not closes) a concurrent lost update to one get/set round trip.
  const persistJar = async () => {
    if (!jarStore || !jarSessionId || !jarTtl || jarTtl <= 0 || captured.length === 0) return;
    const latest = await jarStore.get(jarSessionId, connectionId);
    const fresh = cookieScope(latest, input.integrationId, literalAllowlist);
    for (const [url, setCookies, now] of captured) fresh.capture(url, setCookies, now);
    await jarStore.set(jarSessionId, connectionId, latest, jarTtl);
  };

  const logJarFault = (err: unknown) =>
    logger.error("credential-proxy: could not save the session's cookies", {
      integrationId: input.integrationId,
      connectionId,
      // The name only: the store's error may quote a cookie value.
      error: err instanceof Error ? err.name : typeof err,
    });

  const upstreamProxy = input.upstreamProxy ?? null;

  let redirectOutsideLimit = false;

  // The jar is saved on both ways out: hops received before a throw (off-allowlist redirect,
  // SSRF, timeout) keep their Set-Cookie.
  let outcome;
  try {
    outcome = await runApiCall({
      integrationId: input.integrationId,
      target: input.target,
      headers: literal ? {} : (input.headers ?? {}),
      body: typeof input.body === "string" && input.substituteBody ? input.body : null,
      declaredUris,
      credentials: resolved,
      injectsCredential: (_request, set) => buildInjectedCredentialHeader(set) !== undefined,
      attempt: (request, set) => {
        const headers = new Headers(literal ? input.headers : request.headers);
        const injection = applyInjectedCredentialHeaderToHeaders(headers, set);
        const carrier = credentialCarryingHeader(injection);
        const init: BunFetchRequestInit & { duplex?: string } = {
          method: input.method,
          headers,
          body: request.body ?? input.body ?? undefined,
          ...(input.signal ? { signal: input.signal } : {}),
          ...(upstreamProxy ? { proxy: bunFetchProxy(upstreamProxy) } : {}),
        };
        // fetch spec: streaming body requires `duplex: "half"`.
        if (isStreamBody) init.duplex = "half";
        return {
          init,
          ...(carrier ? { credentialHeader: carrier } : {}),
          injection: injection.kind,
        };
      },
      cookies: async (allowlist) => {
        literalAllowlist = allowlist;
        if (!jarStore || !jarSessionId) return undefined;
        const scope = cookieScope(
          await jarStore.get(jarSessionId, connectionId),
          input.integrationId,
          allowlist,
        );
        return {
          header: (url: string, base: string | null) => scope.header(url, base),
          capture: (url: string, setCookies: string[]) => {
            const now = Date.now();
            scope.capture(url, setCookies, now);
            if (setCookies.length) captured.push([url, setCookies, now]);
          },
        };
      },
      // A buffered body is replayable: a 401 is refreshed and retried once. A streaming body
      // falls through to the `authRefreshed` signal below.
      ...(isStreamBody
        ? {}
        : {
            refresh: async () => {
              try {
                forced = await forceRefreshIntegrationProxyCredentials(
                  refreshSelection,
                  credentialRevision,
                );
              } catch (err) {
                rethrowKeyUnavailable(err, connectionId);
                // Every verdict on the connection is a `null`, not a throw: what lands here is a
                // fault of the refresh, and the caller still gets the original 401.
                logRefreshFault(err, input.integrationId, connectionId);
                return null;
              }
              return forced?.kind === "replay" ? forced.payload : null;
            },
          }),
      // The MCP endpoint is refused on the target before the URL policy, and on every hop: a
      // redirect from an allowlisted URL onto it would otherwise reach the server without the
      // tool policy. The agent's limit holds there too, and on the method a redirect would be
      // sent with (a POST answered by 303 goes on as GET): that 3xx goes back unfollowed.
      checkTarget: (url: string) => {
        if (remoteMcp !== null && targetsMcpEndpoint(url, remoteMcp)) {
          throw remoteMcpEndpointNotProxied(input.integrationId);
        }
        if (access?.methods && apiUrlNamesMethod(url)) {
          throw limitRefusal("the _method query parameter is refused");
        }
        if (!apiUrlAllowed(access, url)) {
          throw limitRefusal(`${templateTarget(input.target)} refused`);
        }
      },
      ...(access ? { allowsMethod: (method: string) => apiMethodAllowed(access, method) } : {}),
      ...(remoteMcp !== null || access
        ? {
            refusedTarget: {
              matches: (url: URL) => {
                if (remoteMcp !== null && targetsMcpEndpoint(url, remoteMcp)) return true;
                redirectOutsideLimit = !apiUrlAllowed(access, url.href);
                return redirectOutsideLimit;
              },
              // The limit's own refusal replaces this below.
              message:
                remoteMcp !== null ? remoteMcpEndpointNotProxied(input.integrationId).message : "",
            },
          }
        : {}),
      // The platform's network is not the manifest author's to declare: a literal
      // `authorized_uris` host skips the SSRF gate only when `EGRESS_ALLOW_INTERNAL_HOSTS` lists it.
      internalHost: isAllowedInternalIdpHost,
      ...(input.bodyLength !== undefined ? { bodyLength: input.bodyLength } : {}),
      ...(upstreamProxy
        ? { fetchFn: refusing407(input.fetch ?? fetch, upstreamProxy) }
        : input.fetch
          ? { fetchFn: input.fetch }
          : {}),
      ...(input.resolveHost ? { resolveHost: input.resolveHost } : {}),
    });
  } catch (err) {
    // The call's own error stays the one thrown; a store fault beside it is logged.
    await persistJar().catch(logJarFault);
    throw err;
  }

  // `target` carries decrypted values and goes on the wire only; messages name `redactedHost`.
  const redactedHost = templateHost(input.target);
  let answer;
  if (outcome.ok) {
    answer = outcome.exchange;
    if (outcome.unfitRefresh !== undefined) {
      logger.warn("credential-proxy: refreshed credential does not fit the call, 401 relayed", {
        integrationId: input.integrationId,
        connectionId,
        reason: outcome.unfitRefresh,
      });
    }
  } else if (outcome.stage === "prepare") {
    const { kind, message } = outcome.refusal;
    if (kind === "credential_unusable") throw unusableCredential(message, input.integrationId);
    throw new ProxyCallError(kind === "unresolved_placeholder" ? kind : "invalid_request", message);
  } else if (outcome.stage === "policy") {
    throw new ProxyCallError(outcome.code, outcome.message);
  } else if (outcome.replayOf && outcome.stage === "send") {
    // A fault of the replay: the caller still gets the original 401.
    logRefreshFault(
      toProxyCallError(
        outcome.error,
        input.integrationId,
        input.target,
        connectionId,
        upstreamProxy,
      ),
      input.integrationId,
      connectionId,
    );
    answer = outcome.replayOf;
  } else {
    await persistJar().catch(logJarFault);
    if (redirectOutsideLimit) {
      throw limitRefusal("a redirect leaving it was not followed", connectionId);
    }
    // A refreshed credential no header can carry is the connection's fault, not transient.
    throw outcome.stage === "inject"
      ? unusableCredential(
          getErrorMessage(outcome.error),
          input.integrationId,
          outcome.replayOf ? connectionId : undefined,
        )
      : toProxyCallError(
          outcome.error,
          input.integrationId,
          input.target,
          connectionId,
          upstreamProxy,
        );
  }
  try {
    await persistJar();
  } catch (err) {
    logJarFault(err);
    // The upstream answered, so the fault names the connection. No `cause`: see `logJarFault`.
    throw new ProxyCallError(
      "session_store_unavailable",
      `Integration ${input.integrationId}: the upstream was called, but the session's cookies could not be saved (host ${redactedHost})`,
      connectionId,
    );
  }

  const res = answer.response;
  const credentialInjection = answer.attempt.injection;
  const credentialForwarded = answer.credentialsForwarded;

  if (res.ok && credentialInjection === "inject" && credentialForwarded && rejectionStreak > 0) {
    clearUpstreamRejections(connectionId, input.integrationId, selection).catch((err: unknown) =>
      logger.warn("credential-proxy: could not clear the connection's rejection streak", {
        connectionId,
        error: getErrorMessage(err),
      }),
    );
  }

  // A 403 `insufficient_scope` naming scopes: the connection's demand, offered to its owner.
  if (res.status === 403 && credentialInjection === "inject" && credentialForwarded) {
    const asked = requiredScopesFromChallenge(res.status, res.headers.get("www-authenticate"));
    if (asked) {
      recordRequestedScopes(
        connectionId,
        input.integrationId,
        selection,
        asked,
        input.run ? { orgId: input.orgId, id: input.run.id } : undefined,
      ).catch((err: unknown) =>
        logger.warn("credential-proxy: could not record the scopes the server asked for", {
          connectionId,
          error: getErrorMessage(err),
        }),
      );
    }
  }

  // Streaming body on 401: credentials may be stale. Force-refresh them
  // server-side (so the *next* call from the caller uses fresh tokens)
  // but we cannot replay the body — surface authRefreshed so the route
  // can signal the client to retry itself with a fresh body stream. Only
  // when the refresh served a credential to retry with: on a verdict it
  // alone is relayed, a retry would meet the same 401.
  if (res.status === 401 && isStreamBody && credentialInjection === "inject") {
    try {
      forced = await forceRefreshIntegrationProxyCredentials(refreshSelection, credentialRevision);
    } catch (err) {
      rethrowKeyUnavailable(err, connectionId);
      logRefreshFault(err, input.integrationId, connectionId);
    }
    return {
      connectionId,
      redactedHost,
      status: res.status,
      headers: res.headers,
      body: res.body,
      ...(forced?.kind === "replay" ? { authRefreshed: true } : {}),
      ...credentialOf(forced),
    };
  }

  const cap = input.maxResponseBytes ?? 0;
  if (cap > 0 && res.body) {
    const capped = capResponseBody(res.body, cap);
    // `truncated` flips only once the stream is consumed by the caller, so
    // forward it as a live getter — snapshotting it here (the old
    // `const { truncated } = …`) always captured the initial `false`.
    return {
      connectionId,
      redactedHost,
      status: res.status,
      headers: res.headers,
      body: capped.body,
      ...credentialOf(forced),
      get truncated() {
        return capped.truncated;
      },
    };
  }

  return {
    connectionId,
    redactedHost,
    status: res.status,
    headers: res.headers,
    body: res.body,
    ...credentialOf(forced),
  };
}

function unusableCredential(
  problem: string,
  integrationId: string,
  connectionId?: string,
): ProxyCallError {
  return new ProxyCallError(
    "credential_unusable",
    credentialUnusableMessage(integrationId, problem),
    connectionId,
  );
}

/** A relayed body whose read failed after its headers arrived, as the proxy's typed error. */
export function bodyReadError(
  err: unknown,
  redactedHost: string,
  connectionId: string,
): ProxyCallError {
  const { code } = classifyApiCallFailure(err);
  const upstream = code === "upstream_timeout" ? code : "upstream_unreachable";
  return new ProxyCallError(upstream, upstreamFailureDetail(redactedHost, upstream), connectionId);
}

/** Bun's `proxy` option for `upstream`: its origin, the credentials as a header. */
function bunFetchProxy(upstream: UpstreamProxy): NonNullable<BunFetchRequestInit["proxy"]> {
  return upstream.authorization
    ? { url: upstream.origin, headers: { "Proxy-Authorization": upstream.authorization } }
    : upstream.origin;
}

/**
 * The egress proxy refused the request with a `407`, which Bun's `fetch` resolves with. Told by its
 * name: the engine rethrows a transport error as a scrubbed copy, name kept.
 */
const UPSTREAM_PROXY_REFUSED = "UpstreamProxyRefusedError";

/** `transport` under `upstream`: a `407` is the proxy's own answer, thrown as a transport failure. */
function refusing407(transport: typeof fetch, upstream: UpstreamProxy): typeof fetch {
  const refusing = async (...args: Parameters<typeof fetch>): Promise<Response> => {
    const response = await transport(...args);
    if (response.status !== 407) return response;
    await response.body?.cancel().catch(() => {});
    const refusal = new Error(
      `the egress proxy ${upstreamProxyAddress(upstream)} refused the request with 407 Proxy Authentication Required`,
    );
    refusal.name = UPSTREAM_PROXY_REFUSED;
    throw refusal;
  };
  return Object.assign(refusing, { preconnect: transport.preconnect });
}

/** `fetchApiCall`'s refusals and transport faults, as the proxy's typed errors. */
function toProxyCallError(
  err: unknown,
  integrationId: string,
  target: string,
  connectionId: string,
  upstream: UpstreamProxy | null = null,
): Error {
  const redactedHost = templateHost(target);
  // Name the proxy the call went through: the failure may be the proxy's.
  const via = upstream ? ` through the egress proxy ${upstreamProxyAddress(upstream)}` : "";
  const failure = classifyApiCallFailure(err);
  const sent = mayHaveReachedUpstream(failure) ? connectionId : undefined;
  switch (failure.code) {
    case "unauthorized_target":
    case "blocked_target": {
      // An authorization refusal is about the URL (the host may be allowed); an SSRF one, the host.
      const named = failure.redirect
        ? ""
        : failure.code === "unauthorized_target"
          ? ` (${templateTarget(target)})`
          : ` (host ${redactedHost})`;
      return new ProxyCallError(
        failure.code,
        `Integration ${integrationId}: ${failure.message}${named}`,
        sent,
      );
    }
    case "upstream_unresolvable":
      return new ProxyCallError(failure.code, failure.message, sent);
    case "credential_unusable":
      return unusableCredential(failure.message, integrationId);
    case "upstream_timeout":
    case "upstream_unreachable":
      return new ProxyCallError(
        failure.code,
        err instanceof Error && err.name === UPSTREAM_PROXY_REFUSED
          ? `${redactedHost} could not be reached: ${err.message}`
          : `${upstreamFailureDetail(redactedHost, failure.code)}${via}`,
        sent,
      );
  }
}

/**
 * Wrap a {@link ReadableStream} so it emits at most `maxBytes` bytes and
 * cancels the upstream source as soon as the cap is hit. The final chunk
 * is sliced at the exact boundary — downstream consumers never see more
 * than `maxBytes` cumulative bytes.
 *
 * `truncated` is exposed as a getter so the caller reads the up-to-date value
 * after the stream has been consumed. It flips to `true` the moment the cap
 * fires; it stays `false` if the upstream ends naturally under the cap.
 */
function capResponseBody(
  source: ReadableStream<Uint8Array>,
  maxBytes: number,
): { body: ReadableStream<Uint8Array>; readonly truncated: boolean } {
  const state = { truncated: false };
  let sent = 0;
  const reader = source.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { value, done } = await reader.read();
      if (done) {
        controller.close();
        return;
      }
      if (!value) return;
      const remaining = maxBytes - sent;
      if (value.byteLength <= remaining) {
        sent += value.byteLength;
        controller.enqueue(value);
        return;
      }
      if (remaining > 0) {
        controller.enqueue(value.slice(0, remaining));
        sent = maxBytes;
      }
      state.truncated = true;
      controller.close();
      await reader.cancel();
    },
    async cancel(reason) {
      await reader.cancel(reason);
    },
  });
  // Expose the flag via a getter so the caller reads the up-to-date value
  // after the stream has been consumed. The explicit return type (no cast)
  // keeps the getter typed without an `as` lie.
  return {
    body,
    get truncated() {
      return state.truncated;
    },
  };
}

/** @internal Exported for unit testing */
export const _capResponseBodyForTesting = capResponseBody;

/** @internal Exported for unit testing */
export const _toProxyCallErrorForTesting = toProxyCallError;
