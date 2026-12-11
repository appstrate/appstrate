// SPDX-License-Identifier: Apache-2.0

/**
 * The sidecar's credential source and journal around the shared `api_call` sequence.
 *
 * {@link executeApiCall} fetches the connection's credentials from the platform (per-run Bearer
 * token), runs the call through `runApiCall` (`@appstrate/afps-runtime`), which prepares it,
 * applies the URL policy, sends it through `fetchApiCall` and replays a 401 once with credentials
 * refreshed through the platform, and journals the outcome. A persistent auth failure is logged
 * once per connection per run.
 *
 * The MCP `api_call` tool handler in `runtime-pi/sidecar/mcp.ts` takes typed JSON-RPC arguments,
 * calls this helper directly, then hands the upstream `Response` to `responseToToolResult` for
 * blob spillover / truncation. Nothing here truncates a body or caches a credential: the
 * platform owns the TTL.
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
  cookieScope,
  credentialUnusableMessage,
  redactCredentialHost,
  runApiCall,
  templateHost,
  type ApiCallExchange,
  type ApiCallFailureClass,
  type ApiCallFailureCode,
  type ApiCallOutcome,
  type CookieJar,
  type PreparedApiCallRequest,
} from "@appstrate/afps-runtime/resolvers";
import { buildInjectedCredentialHeader } from "@appstrate/connect/proxy-primitives";
import { getErrorMessage } from "@appstrate/core/errors";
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
  /** Outbound HTTP proxy URL — empty string disables. */
  proxyUrl?: string;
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
  ApiCallOutcome<CredentialsResponse>,
  { stage: "prepare" }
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
 * Execute an integration call end-to-end through {@link runApiCall}, with the credentials fetched
 * from the platform and refreshed through it on a 401. Journals the call, logs a persistent auth
 * failure once per connection per run. Returns the raw upstream `Response` (body unread) on
 * success, or a structured `{code?, error}` failure.
 */
export async function executeApiCall(args: ApiCallArgs, deps: ApiCallDeps): Promise<ApiCallResult> {
  const { config, cookieJar, fetchFn, fetchCredentials, refreshCredentials, reportedAuthFailures } =
    deps;
  const { integrationId, targetUrl, method, body, substituteBody, signal } = args;
  const scope = credentialScope(integrationId, args.connectionId);

  // Defence in depth: callers have already validated it.
  if (!INTEGRATION_ID_RE.test(integrationId)) {
    return { ok: false, error: "Invalid integration id" };
  }

  let creds: CredentialsResponse;
  try {
    creds = await fetchCredentials(integrationId);
  } catch (err) {
    return { ok: false, error: `Credential fetch failed: ${getErrorMessage(err)}` };
  }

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

  const { mcpEndpoint } = deps;
  const requestStartedAt = performance.now();
  const outcome = await runApiCall({
    integrationId,
    target: targetUrl,
    headers: args.callerHeaders,
    body: substituteBody && body.kind === "buffered" ? (body.text ?? null) : null,
    bodyParts: substituteBody ? [...structuredBodyStrings(body)] : [],
    declaredUris: deps.declaredUris,
    credentials: creds,
    injectsCredential: (_request, set) => buildInjectedCredentialHeader(set) !== undefined,
    attempt: (request, set) => {
      const headers = request.headers;
      // Server-side credential injection (Authorization, X-Api-Key, …).
      const injection = applyInjectedCredentialHeader(headers, set);
      // ONE Cookie header (injected credential + caller cookies): the jar's base.
      const cookieKeys = Object.keys(headers).filter((k) => k.toLowerCase() === "cookie");
      const baseCookie = cookieKeys.map((k) => headers[k]).join("; ");
      for (const k of cookieKeys) delete headers[k];
      if (baseCookie) headers[cookieKeys[0]!] = baseCookie;
      // A caller's multipart Content-Type goes: fetch writes the boundary of the bytes it
      // serialises. Any other Content-Type passes (contract pinned by multipart.test.ts).
      if (body.kind === "formData") {
        for (const key of Object.keys(headers)) {
          if (key.toLowerCase() === "content-type" && /^multipart\//i.test(headers[key] ?? "")) {
            delete headers[key];
          }
        }
      }
      const carrier = credentialCarryingHeader(injection);
      const init: RequestInit & Record<string, unknown> = {
        method,
        headers,
        body: buildBody(request),
        signal,
        proxy: args.proxyUrl || undefined,
      };
      return {
        init,
        ...(carrier ? { credentialHeader: carrier } : {}),
        injection: injection.kind,
      };
    },
    // This call's view of the run-wide jar (docs/architecture/SIDECAR.md), keyed by the
    // connection's credential scope.
    cookies: (literalAllowlist) => cookieScope(cookieJar, scope, literalAllowlist),
    // On a terminal failure the platform `/refresh` flags the connection and answers null: no replay.
    ...(refreshCredentials && config.platformApiUrl && config.runToken
      ? {
          refresh: async (rejected: CredentialsResponse) =>
            reportedAuthFailures.has(scope)
              ? null
              : refreshCredentials(integrationId, rejected).catch(() => null),
        }
      : {}),
    ...(mcpEndpoint
      ? {
          refusedTarget: {
            matches: (url: URL) => targetsMcpEndpoint(url, mcpEndpoint),
            message: "its MCP endpoint is reached through its tools, not api_call",
          },
        }
      : {}),
    // An abort once a request may have left journals the answer standing for the call.
    ...(signal
      ? {
          cancel: {
            signal,
            onCancelled: (answer: ApiCallExchange<CredentialsResponse> | null) => {
              if (answer) journalCall(String(answer.response.status), answer.answered);
            },
          },
        }
      : {}),
    // The sidecar's network is not the manifest author's to declare: a literal `authorized_uris`
    // host skips the SSRF gate only when `EGRESS_ALLOW_INTERNAL_HOSTS` lists it.
    internalHost: isOperatorTrustedEgressHost,
    ...(fetchFn ? { fetchFn } : {}),
    ...(deps.resolveHost ? { resolveHost: deps.resolveHost } : {}),
    logger,
  });

  if (!outcome.ok) {
    switch (outcome.stage) {
      case "prepare": {
        const { kind, message } = outcome.refusal;
        return {
          ok: false,
          code: kind,
          error:
            kind === "credential_unusable"
              ? credentialUnusableMessage(integrationId, message)
              : message,
        };
      }
      case "policy":
        return { ok: false, code: outcome.code, error: outcome.message };
      case "inject":
      case "send": {
        const failure = requestFailure(outcome.failure, integrationId, targetHost);
        // A failed replay that sent nothing leaves the first attempt, which did, as the record.
        if (outcome.dispatched) journalCall(failure.code, null);
        else if (outcome.replayOf) {
          journalCall(String(outcome.replayOf.response.status), outcome.replayOf.answered);
        }
        signal?.throwIfAborted();
        return failure;
      }
    }
  }
  const { exchange, policy } = outcome;
  const upstream = exchange.response;
  const { answered } = exchange;
  const credentialInjection = exchange.attempt.injection;
  if (outcome.unfitRefresh !== undefined) {
    logger.warn("Refreshed credential does not fit the call, 401 relayed", {
      integrationId,
      connectionId: args.connectionId,
      reason: outcome.unfitRefresh,
    });
  }

  // A persistent auth failure, logged once per connection per run. The platform `/refresh` above
  // flags the connection; here only the one refresh attempt per run is gated.
  if (upstream.status === 401 && answered && !reportedAuthFailures.has(scope)) {
    reportedAuthFailures.add(scope);
    logger.warn("Upstream returned 401 after refresh attempt", {
      integrationId,
      connectionId: args.connectionId,
    });
  }

  journalCall(String(upstream.status), answered, upstream.headers.get("www-authenticate"));

  // One line per completed call at LOG_LEVEL=debug: header names only, never the injected secret.
  logger.debug("integration api_call completed", {
    integrationId,
    method,
    // The terminal hop, redacted: a redirect URL routinely carries credentials.
    host: redactCredentialHost(exchange.finalUrl, exchange.credentialFields),
    status: upstream.status,
    durationMs: Math.round(performance.now() - requestStartedAt),
    hops: exchange.hops,
    redirected: exchange.hops > 0,
    // How the credential was applied: a server-injected header (named, never
    // valued) or no injection at all (URL/query-embedded or anonymous).
    authMode: credentialInjection === "inject" ? "header" : credentialInjection,
    injectedHeader:
      credentialInjection === "inject" ? (creds.credentialHeaderName?.toLowerCase() ?? null) : null,
    // Which URL-trust policy gated the call.
    urlPolicy: policy.allowAllUris ? "allow_all" : "allowlist",
    requestHeaderNames: Object.keys(exchange.attempt.init.headers as Record<string, string>),
    // Drops Set-Cookie / WWW-Authenticate / Authorization etc.; keeps
    // operator-useful headers like Location for redirect-loop diagnosis.
    responseHeaders: filterSensitiveHeaders(upstream.headers),
  });

  return { ok: true, response: upstream };
}

/**
 * Outbound refusals and faults as structured failures, under the engine's shared code. Hosts
 * only, as the target template names them: a redirect target may encode capabilities.
 */
function requestFailure(
  failure: ApiCallFailureClass,
  integrationId: string,
  host: string,
): ApiCallFailure & { code: ApiCallFailureCode } {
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
      error = `Upstream timeout: ${host} did not answer in time`;
      break;
    case "upstream_unreachable":
      error = `Upstream request failed${failure.systemCode ? `: ${failure.systemCode}` : ""} (${host})`;
      break;
  }
  return { ok: false, code: failure.code, error };
}
