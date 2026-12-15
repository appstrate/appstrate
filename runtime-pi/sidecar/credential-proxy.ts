// SPDX-License-Identifier: Apache-2.0

/**
 * Shared credential-proxy core.
 *
 * The single code path for all credential-injecting outbound traffic
 * inside the sidecar. {@link executeApiCall} owns the full
 * sequence:
 *
 *   1. Fetch credentials from the platform (per-run Bearer token).
 *   2. Substitute `{{vars}}` into URL / headers / body.
 *   3. Refuse a credential the allowlist does not bound (`credentialUrlPolicy`).
 *   4. Inject the credential header server-side.
 *   5. Send it through `fetchApiCall`, the outbound engine shared with the platform and CLI.
 *   6. Retry once on 401 with a refreshed token.
 *   7. Log persistent auth failures locally (once per connection per run).
 *
 * The MCP `api_call` tool handler in `runtime-pi/sidecar/mcp.ts`
 * takes typed JSON-RPC arguments and calls this helper directly, then
 * hands the resulting upstream `Response` to `responseToToolResult` for
 * blob spillover / truncation.
 *
 * What this module deliberately does NOT do:
 *   - Truncate response bodies. The MCP handler spills oversized or
 *     binary responses to the BlobStore as `resource_link` blocks.
 *   - Cache credentials. Each call fetches fresh from the platform —
 *     the platform owns the TTL.
 */

import {
  applyInjectedCredentialHeader,
  credentialCarryingHeader,
  INTEGRATION_ID_RE,
  type CredentialsResponse,
  type HostResolver,
  type SidecarConfig,
} from "./helpers.ts";
import { isOperatorTrustedEgressHost } from "./ssrf.ts";
import {
  classifyApiCallFailure,
  cookieScope,
  credentialUnusableMessage,
  credentialUrlPolicy,
  fetchApiCall,
  mayHaveReachedUpstream,
  prepareApiCallRequest,
  redactionFields,
  redactCredentialHost,
  templateHost,
  URL_POLICY_REFUSAL_CODE,
  urlPolicyRefusalMessage,
  type ApiCallFailureCode,
  type CookieJar,
  type PreparedApiCallRequest,
} from "@appstrate/afps-runtime/resolvers";
import { buildInjectedCredentialHeader } from "@appstrate/connect/proxy-primitives";
import { getErrorMessage } from "@appstrate/core/errors";
import { upstreamProxyAddress, type UpstreamProxy } from "@appstrate/afps-shared/upstream-proxy";
import { targetsMcpEndpoint, type McpEndpoint } from "@appstrate/core/mcp-endpoint";
import { logger } from "./logger.ts";
import { filterSensitiveHeaders } from "./redact.ts";
import type { CallJournal } from "./call-reporter.ts";

/**
 * Body modes the proxy core accepts. The MCP handler produces "none"
 * for a bodiless call, "buffered" for text + binary uploads, "formData"
 * for the `{ multipart: [...] }` body shape, and "json" for a plain JSON
 * object/array (serialized here, after leaf substitution).
 *
 * The `formData` variant carries a builder closure rather than a
 * pre-baked `FormData` so the per-attempt body can be regenerated with
 * the current credentials — `substituteBody: true` on a string field
 * part must see the refreshed token after a 401-retry, identical to
 * the buffered text path.
 */
export type ApiCallRequestBody =
  | { kind: "none" }
  | { kind: "buffered"; bytes: ArrayBuffer; text?: string }
  | {
      kind: "formData";
      build: (renderPart: PreparedApiCallRequest["renderPart"]) => FormData;
      /**
       * Field-part templates that will undergo `{{var}}` substitution
       * when `substituteBody: true`. Used by the pre-flight check to
       * fail-closed on unresolved placeholders — mirrors the buffered
       * text path. Empty/omitted means no substitution will happen.
       */
      fieldTemplates?: string[];
    }
  | {
      /**
       * A plain JSON object/array body. Serialization is DEFERRED to the
       * proxy (like `formData`) so that `{{var}}` substitution happens on
       * the structured leaf values BEFORE `JSON.stringify` — the serializer
       * then escapes every value, so an injected credential containing `"`
       * or `\` can never produce malformed JSON on the wire. Re-serialized
       * per attempt so a 401-retry sees refreshed credentials.
       */
      kind: "json";
      value: unknown;
    };

interface ApiCallArgs {
  signal?: AbortSignal;
  integrationId: string;
  connectionId: string;
  targetUrl: string;
  method: string;
  /** `fetchApiCall` drops Host, hop-by-hop and framing. */
  callerHeaders: Record<string, string>;
  body: ApiCallRequestBody;
  /** When true, substitute `{{credential}}` placeholders inside the body. */
  substituteBody?: boolean;
}

/**
 * Result of a successful proxy call. The upstream response body has
 * NOT been read yet — the MCP handler passes it to `responseToToolResult`.
 */
interface ApiCallSuccess {
  ok: true;
  response: Response;
}

interface ApiCallFailure {
  ok: false;
  /** Absent on a bad integration id or a failed credential fetch. */
  code?: ApiCallFailureCode | PreparationRefusal["kind"];
  error: string;
}

type PreparationRefusal = Extract<
  ReturnType<typeof prepareApiCallRequest>,
  { ok: false }
>["refusal"];

type ApiCallResult = ApiCallSuccess | ApiCallFailure;

/**
 * The integration-agnostic half of {@link ApiCallDeps}: everything the
 * credential-proxy core needs that is scoped to the RUN rather than to one
 * integration. Built once per sidecar (`buildSidecarRuntimeDeps`) and shared;
 * the credential pair is layered on per bound connection at tool-build time.
 */
export interface ApiCallBaseDeps {
  config: SidecarConfig;
  /** Run-wide sticky-cookie store, read and written through `cookieScope`. */
  cookieJar: CookieJar;
  /** The instance's `PROXY_URL`: every upstream request goes through it. */
  upstreamProxy: UpstreamProxy | null;
  /** Transport override (tests); disables the address pin of `api_call` upstreams. */
  fetchFn?: typeof fetch;
  /**
   * Set tracking which credential scopes already had a persistent auth
   * failure logged in this run. Mutated by the function — shared
   * across calls so a flapping connection only logs once and so the
   * 401-retry path skips the refresh after the first failure.
   */
  reportedAuthFailures: Set<string>;
  /**
   * DNS resolver for the SSRF rebind check — injectable for tests.
   * Production callers omit it (system resolver via `node:dns`).
   */
  resolveHost?: HostResolver;
}

export interface ApiCallDeps extends ApiCallBaseDeps {
  /**
   * The manifest's declared (unrendered) `authorized_uris`. Matching uses the connection's
   * rendered `CredentialsResponse.authorizedUris`; only a host written literally HERE shares
   * cookies or can skip the SSRF gate, so a connection-supplied host never does.
   */
  declaredUris: readonly string[];
  /**
   * The integration's own remote MCP endpoint (`server.url` and its transport), when it has one.
   * `api_call` refuses it on every hop ({@link targetsMcpEndpoint}): that server is reached
   * through its tools, under the agent's tool selection.
   */
  mcpEndpoint?: McpEndpoint;
  fetchCredentials: (integrationId: string) => Promise<CredentialsResponse>;
  /**
   * Force a refresh on a mid-run 401. Resolves to the fresh credentials when
   * the token was actually rotated (the caller replays the request once), or
   * `null` when it was not — on a terminal failure the platform `/refresh`
   * already flagged the connection `needsReconnection`, so the caller must NOT
   * retry with a stale token.
   */
  refreshCredentials?: (
    integrationId: string,
    rejected: CredentialsResponse,
  ) => Promise<CredentialsResponse | null>;
  /**
   * Journals each call that may have reached the upstream, once: the final attempt's status (a
   * 401 replay included), or the failure code of an exchange that failed after dispatch.
   */
  journal: CallJournal;
}

/** `value` with `render` applied to its string leaves: `JSON.stringify` then escapes each. */
function mapJsonStrings(value: unknown, render: (leaf: string) => string): unknown {
  if (typeof value === "string") return render(value);
  if (Array.isArray(value)) return value.map((v) => mapJsonStrings(v, render));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, mapJsonStrings(v, render)]),
    );
  }
  return value;
}

/** The string leaves of a JSON value: what {@link mapJsonStrings} renders. */
function* jsonStringLeaves(value: unknown): Generator<string> {
  if (typeof value === "string") yield value;
  else if (Array.isArray(value)) for (const v of value) yield* jsonStringLeaves(v);
  else if (value && typeof value === "object") {
    for (const v of Object.values(value)) yield* jsonStringLeaves(v);
  }
}

/** Exhaustiveness guard: a new body kind without a buildBody case fails to compile here. */
function assertNever(value: never): never {
  throw new Error(`Unhandled request-body kind: ${JSON.stringify(value)}`);
}

/**
 * Per-connection key of the cookie jar and the 401 verdicts (`reportedAuthFailures`): two
 * connections of one integration never share a cookie nor a persistent-401 verdict. NUL occurs
 * in neither a package id (`INTEGRATION_ID_RE`) nor a connection uuid, so the two parts are
 * unambiguous and no integration id can be crafted to forge another's scope.
 */
export function credentialScope(integrationId: string, connectionId: string): string {
  return `${integrationId}\u0000${connectionId}`;
}

/** Strings a structured body substitutes itself, read before JSON escaping hides `{{\tkey}}`. */
function structuredBodyStrings(body: ApiCallRequestBody): Iterable<string> {
  switch (body.kind) {
    case "none":
    case "buffered":
      return [];
    case "formData":
      return body.fieldTemplates ?? [];
    case "json":
      return jsonStringLeaves(body.value);
    default:
      return assertNever(body);
  }
}

/**
 * Bun's `proxy` option for an `api_call`: the instance proxy, or `false`. On Bun 1.4.2 `false`
 * is not direct when `HTTP(S)_PROXY` is set in the sidecar's env; none is, no launcher passes one.
 */
function bunFetchProxy(upstream: UpstreamProxy | null): Bun.FetchProxyOption {
  if (!upstream) return false;
  return upstream.authorization
    ? { url: upstream.origin, headers: { "Proxy-Authorization": upstream.authorization } }
    : upstream.origin;
}

/** A 407 under an upstream proxy is the proxy's refusal, which Bun's fetch resolves with. */
function upstreamProxyRefusal(
  upstream: UpstreamProxy,
  host: string,
): ApiCallFailure & { code: "upstream_unreachable" } {
  const address = upstreamProxyAddress(upstream);
  return {
    ok: false,
    code: "upstream_unreachable",
    error: `Upstream request failed: the egress proxy ${address} refused it with 407 Proxy Authentication Required (${host})`,
  };
}

/**
 * Execute an integration call end-to-end: fetch credentials, validate
 * the URL, substitute placeholders, inject the credential header
 * server-side, send the request, retry once on 401, capture cookies,
 * log persistent auth failures. Returns the raw upstream `Response`
 * (body unread) on success, or a structured `{code?, error}` failure.
 */
export async function executeApiCall(args: ApiCallArgs, deps: ApiCallDeps): Promise<ApiCallResult> {
  const { config, cookieJar, fetchFn, fetchCredentials, refreshCredentials, reportedAuthFailures } =
    deps;
  const proxy = bunFetchProxy(deps.upstreamProxy);
  const { integrationId, targetUrl, method, body, substituteBody } = args;
  const scope = credentialScope(integrationId, args.connectionId);

  // 1. Validate integrationId format (defence in depth — callers should
  //    have already done this, but cheap to repeat).
  if (!INTEGRATION_ID_RE.test(integrationId)) {
    return { ok: false, error: "Invalid integration id" };
  }

  // 2. Fetch credentials.
  let creds: CredentialsResponse;
  try {
    creds = await fetchCredentials(integrationId);
  } catch (err) {
    return { ok: false, error: `Credential fetch failed: ${getErrorMessage(err)}` };
  }

  // 3. Substitute {{vars}} in the target, the caller's headers and a text body.
  const prepareFor = (fields: Record<string, string>) =>
    prepareApiCallRequest({
      target: targetUrl,
      headers: args.callerHeaders,
      body: substituteBody && body.kind === "buffered" ? (body.text ?? null) : null,
      bodyParts: substituteBody ? [...structuredBodyStrings(body)] : [],
      fields,
    });
  const prepared = prepareFor(creds.credentials);
  if (!prepared.ok) {
    const { kind, message } = prepared.refusal;
    return {
      ok: false,
      code: kind,
      error:
        kind === "credential_unusable"
          ? credentialUnusableMessage(integrationId, message)
          : message,
    };
  }
  const resolvedUrl = prepared.request.url;
  // Checked by `fetchApiCall` on every hop, the initial target included, before it is sent.
  const { mcpEndpoint } = deps;
  const refusedTarget = mcpEndpoint
    ? {
        matches: (url: URL) => targetsMcpEndpoint(url, mcpEndpoint),
        message: "its MCP endpoint is reached through its tools, not api_call",
      }
    : undefined;

  // 4. URL policy (docs/architecture/SIDECAR.md); the per-hop gate runs inside `fetchApiCall`.
  const authorizedUris = creds.authorizedUris ?? [];
  const policy = credentialUrlPolicy({
    target: resolvedUrl,
    templates: prepared.request.templates,
    fields: creds.credentials,
    allowAllUris: creds.allowAllUris,
    declaredUris: deps.declaredUris,
    authorizedUris,
    injectsCredential: buildInjectedCredentialHeader(creds) !== undefined,
  });
  if (policy.refuse) {
    return {
      ok: false,
      code: URL_POLICY_REFUSAL_CODE[policy.refuse],
      error: urlPolicyRefusalMessage(policy.refuse, integrationId, templateHost(targetUrl)),
    };
  }
  // Reassigned when a 401 retry runs with refreshed credentials.
  let redactFields = redactionFields(policy, creds.credentials);
  const targetHost = templateHost(targetUrl);
  // Journaled on the template's host: a `{{field}}` stays as written, never its value.
  const journalStarted = performance.now();
  const journalStartedAtMs = Date.now();
  const journalCall = (
    outcome: string,
    answeredBy: CredentialsResponse | null,
    challenge?: string | null,
  ) =>
    deps.journal({
      method,
      host: targetHost,
      outcome,
      durationMs: performance.now() - journalStarted,
      startedAtMs: journalStartedAtMs,
      credential: answeredBy ? { revision: answeredBy.credentialRevision } : null,
      challenge,
    });
  // `undispatched` runs when the failed request sent nothing: a replay's refusal then leaves the
  // first attempt, which did reach the upstream, as the call's record.
  const failedCall = (err: unknown, undispatched?: () => void): ApiCallFailure => {
    const { failure, dispatched } = wrapRequestError(
      err,
      integrationId,
      targetHost,
      deps.upstreamProxy,
    );
    if (dispatched) journalCall(failure.code, null);
    else undispatched?.();
    return failure;
  };

  const { upstreamProxy } = deps;
  const proxyRefusal = async (
    response: Response,
  ): Promise<ReturnType<typeof upstreamProxyRefusal> | null> => {
    if (!upstreamProxy || response.status !== 407) return null;
    await response.body?.cancel().catch(() => {});
    return upstreamProxyRefusal(upstreamProxy, targetHost);
  };

  // 4b. This call's view of the run-wide jar (docs/architecture/SIDECAR.md), keyed by the
  //     connection's credential scope. Siblings are gated per URL, whatever gated the initial target.
  const cookies = cookieScope(cookieJar, scope, policy.allowAllUris ? null : deps.declaredUris);

  const buildBody = (
    caller: Pick<PreparedApiCallRequest, "body" | "renderPart">,
  ): ArrayBuffer | string | FormData | undefined => {
    const renderPart = substituteBody ? caller.renderPart : (part: string) => part;
    switch (body.kind) {
      case "none":
        return undefined;
      case "formData":
        return body.build(renderPart);
      case "json":
        return JSON.stringify(mapJsonStrings(body.value, renderPart));
      case "buffered":
        return caller.body ?? body.bytes;
      default:
        return assertNever(body);
    }
  };

  /**
   * One outbound attempt, from the call as prepared for `activeCreds`. Returns
   * the upstream `Response` and the logical URL of the terminal hop.
   */
  const doUpstreamRequest = async (
    activeCreds: CredentialsResponse,
    caller: PreparedApiCallRequest,
  ): Promise<{
    response: Response;
    finalUrl: string;
    hops: number;
    credentialsForwarded: boolean;
    /**
     * Names (never values) of the headers sent on the wire after
     * credential injection — surfaced for the debug diagnostic envelope
     * so an operator can see *which* headers were injected without ever
     * logging the secret itself.
     */
    requestHeaderNames: string[];
    /** Whether this attempt used the platform credential or an allowed caller override. */
    credentialInjection: "inject" | "caller_override" | "none";
  }> => {
    const { headers: resolvedHeaders, credentialHeaders } = caller;
    // Server-side credential injection (Authorization, X-Api-Key, …).
    const credentialInjection = applyInjectedCredentialHeader(resolvedHeaders, activeCreds);
    const carrier = credentialCarryingHeader(credentialInjection);
    if (carrier) credentialHeaders.push(carrier);
    // ONE Cookie header (injected credential + caller cookies): the jar's base.
    const cookieKeys = Object.keys(resolvedHeaders).filter((k) => k.toLowerCase() === "cookie");
    const baseCookie = cookieKeys.map((k) => resolvedHeaders[k]).join("; ");
    for (const k of cookieKeys) delete resolvedHeaders[k];
    if (baseCookie) resolvedHeaders[cookieKeys[0]!] = baseCookie;

    // For the FormData body shape, drop a caller-supplied *multipart*
    // Content-Type (matched case-insensitively on the header NAME) so Bun's
    // fetch generates the `multipart/form-data; boundary=…` header itself —
    // a stale `boundary=old` token would desync from the bytes fetch
    // serialises and produce a wire-broken request upstream. The strip is
    // deliberately scoped to `multipart/*` VALUES only: a non-multipart
    // Content-Type (e.g. `application/json`) passes through untouched —
    // fetch's Request construction overrides it for the FormData body
    // anyway, and stripping it here would silently rewrite headers the
    // caller explicitly set (contract pinned by multipart.test.ts).
    if (body.kind === "formData") {
      for (const key of Object.keys(resolvedHeaders)) {
        if (
          key.toLowerCase() === "content-type" &&
          /^multipart\//i.test(resolvedHeaders[key] ?? "")
        ) {
          delete resolvedHeaders[key];
        }
      }
    }

    const init: RequestInit & Record<string, unknown> = {
      method,
      headers: resolvedHeaders,
      body: buildBody(caller),
      signal: args.signal,
      proxy,
    };
    const sent = await fetchApiCall({
      url: resolvedUrl,
      init,
      authorizedUris,
      declaredUris: deps.declaredUris,
      // The 4 policy, not the raw flag: a templated credential must not leave the allowlist.
      allowAllUris: policy.allowAllUris,
      credentialHeaders,
      // The sidecar's network is not the manifest author's to declare: a literal `authorized_uris`
      // host skips the SSRF gate only when `EGRESS_ALLOW_INTERNAL_HOSTS` lists it.
      internalHost: isOperatorTrustedEgressHost,
      ...(refusedTarget ? { refusedTarget } : {}),
      cookies,
      integrationId,
      ...(fetchFn ? { fetchFn } : {}),
      ...(deps.resolveHost ? { resolveHost: deps.resolveHost } : {}),
      logger,
      targetHost,
      credentialFields: redactionFields(policy, activeCreds.credentials),
    });
    return {
      ...sent,
      requestHeaderNames: Object.keys(resolvedHeaders),
      credentialInjection: credentialInjection.kind,
    };
  };

  // 5. First outbound request. Network/timeout errors surface as a
  //    structured failure rather than a raw exception.
  const requestStartedAt = performance.now();
  let upstream: Response;
  // No initializers: the try below assigns every one and the catch returns,
  // so any value here is unreadable. `upstreamFinalUrl` is the terminal hop of
  // the chain `fetchApiCall` follows, read only by the debug envelope (redacted:
  // a redirect URL routinely carries credentials); a 401 replay re-issues
  // against the resolved target and overwrites it.
  let upstreamFinalUrl: string;
  let upstreamHops: number;
  let requestHeaderNames: string[];
  let credentialInjection: "inject" | "caller_override" | "none";
  // The credentials the terminal response answered; null when no hop carried them to it.
  let answered: CredentialsResponse | null;
  // An abort from here on may follow a dispatched request: the call is journaled before the abort
  // is rethrown. Before this point nothing was sent, and nothing is journaled.
  args.signal?.throwIfAborted();
  try {
    const r = await doUpstreamRequest(creds, prepared.request);
    upstream = r.response;
    upstreamFinalUrl = r.finalUrl;
    upstreamHops = r.hops;
    requestHeaderNames = r.requestHeaderNames;
    credentialInjection = r.credentialInjection;
    answered = r.credentialInjection === "inject" && r.credentialsForwarded ? creds : null;
  } catch (err) {
    const failure = failedCall(err);
    args.signal?.throwIfAborted();
    return failure;
  }
  // Journaled only when a redirect hop before the refused one reached the target.
  const refused = await proxyRefusal(upstream);
  if (refused) {
    if (upstreamHops > 0) journalCall(refused.code, null);
    args.signal?.throwIfAborted();
    return refused;
  }

  // 5b. Retry on 401 — force a refresh and re-issue the call. The platform
  //     `/refresh` flags the connection needsReconnection when the credential
  //     is terminally dead (revoked / unrefreshable / a non-oauth2 auth that
  //     401'd), so a `null` result means "do not retry". A non-null result is
  //     a genuine token rotation; replay once.
  if (args.signal?.aborted) {
    journalCall(String(upstream.status), answered);
    args.signal.throwIfAborted();
  }
  if (
    upstream.status === 401 &&
    refreshCredentials &&
    config.platformApiUrl &&
    config.runToken &&
    answered &&
    !reportedAuthFailures.has(scope)
  ) {
    const fresh = await refreshCredentials(integrationId, answered).catch(() => null);
    // Headers and body are substituted again from the refreshed set; the target keeps its first
    // rendering. A set that no longer fills the call is not replayed: the 401 stands.
    const again = fresh ? prepareFor(fresh.credentials) : null;
    if (again && !again.ok) {
      logger.warn("Refreshed credential does not fit the call, 401 relayed", {
        integrationId,
        connectionId: args.connectionId,
        reason: again.refusal.message,
      });
    }
    if (fresh && again?.ok) {
      redactFields = redactionFields(policy, fresh.credentials);
      // Aborted during the refresh: the 401 is the call's answer.
      if (args.signal?.aborted) {
        journalCall(String(upstream.status), answered);
        args.signal.throwIfAborted();
      }
      const first = { status: String(upstream.status), answered };
      try {
        const r = await doUpstreamRequest(fresh, again.request);
        upstream = r.response;
        upstreamFinalUrl = r.finalUrl;
        upstreamHops = r.hops;
        requestHeaderNames = r.requestHeaderNames;
        credentialInjection = r.credentialInjection;
        answered = r.credentialInjection === "inject" && r.credentialsForwarded ? fresh : null;
      } catch (err) {
        const failure = failedCall(err, () => journalCall(String(upstream.status), answered));
        args.signal?.throwIfAborted();
        return failure;
      }
      // The proxy refused the replay: the first attempt, which reached the target, is the record.
      const replayRefused = await proxyRefusal(upstream);
      if (replayRefused) {
        journalCall(first.status, first.answered);
        args.signal?.throwIfAborted();
        return replayRefused;
      }
    }
  }

  // 6. Log a persistent auth failure once per connection per run. The flag is
  //    set platform-side by the `/refresh` call above (which returns null on a
  //    terminal credential); here we only gate the one-refresh-attempt-per-run
  //    behaviour and surface a log line.
  if (upstream.status === 401 && answered && !reportedAuthFailures.has(scope)) {
    reportedAuthFailures.add(scope);
    logger.warn("Upstream returned 401 after refresh attempt", {
      integrationId,
      connectionId: args.connectionId,
    });
  }

  journalCall(String(upstream.status), answered, upstream.headers.get("www-authenticate"));

  // 7. Success-path diagnostic envelope. One structured line per
  //    completed call — resolved auth mode, hop count, status, duration,
  //    and the request/response header *names* (values redacted). Only
  //    emitted at LOG_LEVEL=debug, so it is silent in default production
  //    output yet available when an operator is debugging a provider call
  //    (401/403/redirect loop) without leaking the injected secret.
  logger.debug("integration api_call completed", {
    integrationId,
    method,
    host: redactCredentialHost(upstreamFinalUrl, redactFields),
    status: upstream.status,
    durationMs: Math.round(performance.now() - requestStartedAt),
    hops: upstreamHops,
    redirected: upstreamHops > 0,
    // How the credential was applied: a server-injected header (named, never
    // valued) or no injection at all (URL/query-embedded or anonymous).
    authMode: credentialInjection === "inject" ? "header" : credentialInjection,
    injectedHeader:
      credentialInjection === "inject" ? (creds.credentialHeaderName?.toLowerCase() ?? null) : null,
    // Which URL-trust policy gated the call.
    urlPolicy: policy.allowAllUris ? "allow_all" : "allowlist",
    requestHeaderNames,
    // Drops Set-Cookie / WWW-Authenticate / Authorization etc.; keeps
    // operator-useful headers like Location for redirect-loop diagnosis.
    responseHeaders: filterSensitiveHeaders(upstream.headers),
  });

  return { ok: true, response: upstream };
}

/**
 * Outbound refusals and faults as structured failures, under the engine's shared code. Hosts
 * only, as the target template names them: a redirect target may encode capabilities.
 * `dispatched`: the exchange failed after a request may have reached the upstream.
 */
function wrapRequestError(
  err: unknown,
  integrationId: string,
  host: string,
  upstream: UpstreamProxy | null,
): { failure: ApiCallFailure & { code: ApiCallFailureCode }; dispatched: boolean } {
  // Name the proxy the call went through, as a 407 does: the failure may be the proxy's.
  const via = upstream ? ` through the egress proxy ${upstreamProxyAddress(upstream)}` : "";
  const failure = classifyApiCallFailure(err);
  const dispatched = mayHaveReachedUpstream(failure);
  let error: string;
  switch (failure.code) {
    case "unauthorized_target":
    case "blocked_target":
      error = failure.redirect
        ? failure.message
        : `Integration "${integrationId}": ${failure.message}`;
      break;
    case "upstream_unresolvable":
      error = `Integration "${integrationId}": ${failure.message}`;
      break;
    case "credential_unusable":
      error = credentialUnusableMessage(integrationId, failure.message);
      break;
    case "upstream_timeout":
      error = `Upstream timeout: ${host} did not answer in time${via}`;
      break;
    case "upstream_unreachable":
      error = `Upstream request failed${failure.systemCode ? `: ${failure.systemCode}` : ""}${via} (${host})`;
      break;
  }
  return { failure: { ok: false, code: failure.code, error }, dispatched };
}
