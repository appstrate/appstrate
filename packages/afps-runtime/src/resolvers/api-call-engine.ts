// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * The outbound half of every `api_call` path (platform proxy, CLI):
 * allowlist + SSRF gate on every hop with the connection pinned, credentials
 * kept only across allowlisted origins, per-hop cookie capture, one deadline.
 * The sequence around it, 401 replay included, is `runApiCall` (`./api-call-sequence.ts`).
 */

import {
  DEFAULT_MAX_REDIRECTS,
  guardedFetchChain,
  SsrfBlockedError,
  type GuardedFetchResult,
} from "@appstrate/afps-shared/guarded-fetch";
import type { HostResolver } from "@appstrate/afps-shared/ssrf-dns";
import {
  assertHttpFieldValue,
  queryCredentialMask,
  UnsendableValueError,
  type QueryCredential,
} from "@appstrate/afps-shared/delivery-http";
import { hasUserinfo } from "@appstrate/afps-shared/connection-variables";
import {
  hostLiterallyAllowlisted,
  matchesAuthorizedUriSpec,
} from "@appstrate/afps-shared/authorized-uris";
import { cookieScope, type CookieScope } from "./cookie-jar.ts";
import { ENGINE_FAILURE_CODE } from "./api-call-failure-codes.ts";
import { credentialStaysWithinBound, INJECTED_CREDENTIAL } from "./credential-guard.ts";

/** Deadline of one upstream `api_call` exchange, body included, on every path. */
export const API_CALL_TIMEOUT_MS = 30_000;

/** RFC 9110 §7.6.1 connection-specific headers plus the proxy-auth pair: never forwarded by a proxy. */
export const HOP_BY_HOP_HEADERS: ReadonlySet<string> = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/** Upstream response headers no caller is shown: a cookie can be the credential. The jar keeps them. */
export const RESPONSE_COOKIE_HEADERS: ReadonlySet<string> = new Set(["set-cookie", "set-cookie2"]);

/** Caller headers minus Host, Content-Length, hop-by-hop and `Connection`-named ones (a credential
 * excepted). The one caller-header rule. Throws {@link UnsendableValueError} on a value that is
 * no HTTP field value, before `Headers` can quote it in its own TypeError. */
export function forwardableHeaders(
  init: Pick<RequestInit, "headers">,
  credentialHeaders: readonly string[] = [],
): Headers {
  const given =
    init.headers instanceof Headers
      ? [...init.headers]
      : Array.isArray(init.headers)
        ? init.headers
        : Object.entries(init.headers ?? {});
  for (const [name, value] of given) assertHttpFieldValue(String(name), String(value));
  const headers = new Headers(init.headers);
  const credential = new Set(credentialHeaders.map((h) => h.toLowerCase()));
  const named = new Set(
    (headers.get("connection") ?? "").split(",").map((t) => t.trim().toLowerCase()),
  );
  for (const name of [...headers.keys()]) {
    if (
      name === "host" ||
      name === "content-length" ||
      HOP_BY_HOP_HEADERS.has(name) ||
      (named.has(name) && !credential.has(name))
    ) {
      headers.delete(name);
    }
  }
  return headers;
}

/**
 * A target refused: off the allowlist, blocked by the SSRF gate, or with no DNS answer
 * (`unresolvable`). A redirect's message names its host, credential values scrubbed, never the URL
 * (`?token=…`).
 */
export class ApiCallRefusedError extends Error {
  constructor(
    public readonly kind: "ssrf" | "not_authorized" | "unresolvable",
    message: string,
    /** A redirect hop was refused; `false` is the initial target, before any byte was sent. */
    public readonly redirect = false,
  ) {
    super(message);
    this.name = "ApiCallRefusedError";
  }
}

/** Why an `api_call` exchange failed, on every path (platform proxy, CLI). */
export interface ApiCallFailureClass {
  code: (typeof ENGINE_FAILURE_CODE)[keyof typeof ENGINE_FAILURE_CODE];
  /** A redirect hop was refused, not the initial target. */
  redirect: boolean;
  /** The refusal's message (hosts redacted); a transport error's own message. */
  message: string;
  /** A transport error's system code: Bun's `ConnectionRefused`, Node's `ECONNREFUSED`. */
  systemCode?: string;
}

/** Classify what {@link fetchApiCall} threw; each path maps the class to its own output. */
export function classifyApiCallFailure(err: unknown): ApiCallFailureClass {
  const failure = (kind: keyof typeof ENGINE_FAILURE_CODE, message: string, redirect = false) => ({
    code: ENGINE_FAILURE_CODE[kind],
    redirect,
    message,
  });
  if (err instanceof ApiCallRefusedError) return failure(err.kind, err.message, err.redirect);
  if (err instanceof UnsendableValueError) return failure("unsendable", err.message);
  const error = err instanceof Error ? err : new Error(String(err));
  if (error.name === "TimeoutError") return failure("timeout", error.message);
  const systemCode = (error as { code?: unknown }).code;
  return {
    ...failure("transport", error.message),
    ...(typeof systemCode === "string" ? { systemCode } : {}),
  };
}

/** Whether the request may have reached the upstream: only a refusal of the initial target sends nothing. */
export function mayHaveReachedUpstream(failure: ApiCallFailureClass): boolean {
  return (
    failure.redirect ||
    failure.code === "upstream_timeout" ||
    failure.code === "upstream_unreachable"
  );
}

/** Extract hostname for audit logs, never throwing. */
function redactHost(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "<unparseable>";
  }
}

/** Each credential value, raw or percent-encoded, → `{{field}}`; longest first (overlaps). */
function redactCredentialValues(value: string, fields: Readonly<Record<string, string>>): string {
  const needles: Array<[string, string]> = [];
  for (const [name, fieldValue] of Object.entries(fields)) {
    if (fieldValue.length === 0) continue;
    needles.push([fieldValue, name]);
    // `encodeURIComponent` throws on a lone surrogate.
    const encoded = fieldValue.isWellFormed() ? encodeURIComponent(fieldValue) : fieldValue;
    if (encoded !== fieldValue) needles.push([encoded, name]);
  }
  needles.sort((a, b) => b[0].length - a[0].length);
  let out = value;
  for (const [needle, name] of needles) out = out.split(needle).join(`{{${name}}}`);
  return out;
}

/** {@link redactHost}, credential values scrubbed (lowercased, as WHATWG lowercases hosts). */
export function redactCredentialHost(
  url: string,
  fields: Readonly<Record<string, string>>,
): string {
  const lowered = Object.fromEntries(
    Object.entries(fields).map(([name, v]) => [name, v.toLowerCase()]),
  );
  return redactCredentialValues(redactHost(url), lowered);
}

/** Every URL cut to its redacted host, then credential values scrubbed. */
function redactCredentialMessage(
  message: string,
  fields: Readonly<Record<string, string>>,
): string {
  return redactCredentialValues(
    message.replace(/https?:\/\/[^\s"'<>]+/gi, (url) => redactCredentialHost(url, fields)),
    fields,
  );
}

/**
 * `err` as-is when `fields` is empty (untemplated call); otherwise a same-`name` Error with the
 * message scrubbed and a system `code` kept, nothing else — Bun keeps the full URL on `.path` even
 * when the message has none.
 */
function scrubTransportError(err: unknown, fields: Readonly<Record<string, string>>): unknown {
  if (!(err instanceof Error) || Object.keys(fields).length === 0) return err;
  const clean = new Error(redactCredentialMessage(err.message, fields));
  clean.name = err.name;
  const code = (err as { code?: unknown }).code;
  // A credential can be shaped like a system code (`sk_live_abc`): drop any code that holds one.
  if (
    typeof code === "string" &&
    /^[A-Za-z][A-Za-z0-9_]*$/.test(code) &&
    !Object.values(fields).some((value) => value.length > 0 && code.includes(value))
  )
    Object.assign(clean, { code });
  return clean;
}

/**
 * The status to relay for an upstream's: an invalid one is a server error (RFC 9110 §15), and no
 * `Response` can be built with it.
 */
export function relayableStatus(status: number): number {
  return status >= 200 && status <= 599 ? status : 502;
}

/**
 * `response` under `headers`, without its `url`, a failing body read scrubbed of `values` as a
 * transport error is: Bun puts the request URL on that one too, and `Bun.serve` prints it. The body
 * is relayed as the upstream wrote it.
 */
function withScrubbedBody(
  response: Response,
  headers: Headers,
  values: Readonly<Record<string, string>>,
): Response {
  const reader = response.body?.getReader();
  const body = reader
    ? new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const { done, value } = await reader.read();
            if (done) controller.close();
            else controller.enqueue(value);
          } catch (err) {
            controller.error(scrubTransportError(err, values));
          }
        },
        cancel: (reason) => reader.cancel(reason),
      })
    : null;
  const { status, statusText } = response;
  return new Response(body, { status: relayableStatus(status), statusText, headers });
}

/**
 * The response to a request whose query carried `credential`, as its caller may hold it: the pair
 * masked in every header, an upstream repeating its request URL in any of them (`Location`,
 * `Link`, `WWW-Authenticate`, a vendor's own), the rest as {@link withScrubbedBody} leaves it.
 */
export function redactQueryCredential(response: Response, credential: QueryCredential): Response {
  return maskedResponse(response, queryCredentialMask(credential), scrubbedValues({}, credential));
}

function maskedResponse(
  response: Response,
  mask: (text: string) => string,
  values: Readonly<Record<string, string>>,
): Response {
  const headers = new Headers();
  // Iterating yields each `Set-Cookie` apart, and `append` keeps them so.
  for (const [name, value] of response.headers) headers.append(name, mask(value));
  return withScrubbedBody(response, headers, values);
}

function scrubbedValues(
  fields: Readonly<Record<string, string>>,
  credential: QueryCredential | undefined,
): Readonly<Record<string, string>> {
  return credential ? { ...fields, [INJECTED_CREDENTIAL]: credential.value } : fields;
}

interface ApiCallLogger {
  warn(message: string, fields?: Record<string, unknown>): void;
}

export interface FetchApiCallOptions {
  url: string;
  /** Method, headers (credential already injected), body, and optionally the caller's signal. */
  init: RequestInit;
  /** The connection's rendered `authorized_uris`: what a target and every hop must match. */
  authorizedUris: readonly string[];
  /** The manifest's declared (unrendered) list: only its literal hosts share cookies or can skip SSRF. */
  declaredUris: readonly string[];
  /** `credentialUrlPolicy(...).allowAllUris` — never the raw manifest flag. */
  allowAllUris: boolean;
  /** Names of the headers that carry a credential (injected or substituted). */
  credentialHeaders: readonly string[];
  /** The injected credential a query parameter carries, never part of `url`. */
  queryCredential?: QueryCredential;
  /**
   * Whether the operator of the network this call leaves from lets it reach an internal address
   * behind `hostname`. A host skips the SSRF gate only when this accepts it AND `declaredUris`
   * names it literally, never under `allowAllUris`: the operator vouches for the host, the
   * manifest for the call. Same rule on a redirect hop. A host only a glob or a rendered entry
   * matches is always gated.
   */
  internalHost: (hostname: string) => boolean;
  /**
   * A target refused on every hop, the initial one included, before anything is sent to it,
   * whatever the allowlist says. `message` is the refusal's text.
   */
  refusedTarget?: { matches: (url: URL) => boolean; message: string };
  /**
   * Whether the caller lets a redirect be followed, given the method it would be sent with. One it
   * does not is answered as a redirect off `authorizedUris` is.
   */
  followsRedirect?: (url: URL, method: string) => boolean;
  /** The caller's cookie view; omitted = a jar living for this call's redirect chain only. */
  cookies?: CookieScope;
  integrationId: string;
  /** Transport override (tests): disables the address pin. Omitted = pinned global `fetch`. */
  fetchFn?: typeof fetch;
  resolveHost?: HostResolver;
  /** Byte length of a `ReadableStream` body from a trusted source (the file size, the request's own
   * framing), sent as its Content-Length. Omitted = chunked. A caller's Content-Length never is. */
  bodyLength?: number;
  /** The target's host as its template names it (`templateHost`): what a message about it echoes. */
  targetHost: string;
  /** Credential values scrubbed from the redirect hosts and transport errors a message names. */
  credentialFields: Readonly<Record<string, string>>;
  logger?: ApiCallLogger;
}

/**
 * Send one `api_call` upstream. Throws {@link ApiCallRefusedError} (the initial target or a hop
 * refused), {@link UnsendableValueError} (nothing sent) or the scrubbed transport error. A
 * redirect off `authorized_uris` (when gated) is returned unfollowed, its 3xx as the upstream sent
 * it, unless the call substitutes a credential (then refused); so is any redirect of a
 * `ReadableStream` body, which cannot be replayed. The answer to a `queryCredential` is masked as by
 * {@link redactQueryCredential}, that to any other templated call goes through
 * {@link withScrubbedBody}.
 */
export async function fetchApiCall(opts: FetchApiCallOptions): Promise<GuardedFetchResult> {
  const { credentialFields: fields, queryCredential } = opts;
  const { authorizedUris, declaredUris, allowAllUris } = opts;
  if (!URL.canParse(opts.url)) throw new ApiCallRefusedError("ssrf", "Invalid target URL");
  // Never echo the URL: its userinfo may be a substituted credential.
  if (hasUserinfo(opts.url)) {
    throw new ApiCallRefusedError(
      "not_authorized",
      "The target URL carries userinfo (user:password@host); the proxy injects the credential, remove it from the URL",
    );
  }
  const gated = !allowAllUris;
  const inAllowlist = (url: URL) =>
    authorizedUris.some((p) => matchesAuthorizedUriSpec(p, url.href));
  // The pre-send guard bounds the target; a credential follows a hop only inside the same bound.
  // `credentialFields` is non-empty exactly when the call substitutes a credential (`redactionFields`).
  const substitutesCredential = Object.keys(fields).length > 0;
  const carriesCredential =
    opts.credentialHeaders.length > 0 || queryCredential !== undefined || substitutesCredential;
  const forwardCredentials = (url: URL) =>
    inAllowlist(url) &&
    (!carriesCredential || credentialStaysWithinBound(url.href, authorizedUris));
  const warn = (message: string, hop: number, host: string) =>
    opts.logger?.warn(message, { integrationId: opts.integrationId, hop, host });
  const redirectRefused = (kind: ApiCallRefusedError["kind"], host: string) =>
    new ApiCallRefusedError(
      kind,
      `Redirect blocked (${kind === "not_authorized" ? "unauthorized" : kind}): host=${host}`,
      true,
    );

  const callerSignal = opts.init.signal;
  const signal = AbortSignal.any([
    AbortSignal.timeout(API_CALL_TIMEOUT_MS),
    ...(callerSignal ? [callerSignal] : []),
  ]);
  try {
    const headers = forwardableHeaders(opts.init, opts.credentialHeaders);
    const streamed = opts.init.body instanceof ReadableStream;
    if (streamed && opts.bodyLength !== undefined) {
      headers.set("content-length", String(opts.bodyLength));
    }
    const { refusedTarget } = opts;
    const refuseTarget = (url: URL, hop: number) => {
      if (refusedTarget?.matches(url)) {
        if (hop > 0)
          warn("Redirect refused (refused target)", hop, redactCredentialHost(url.href, fields));
        throw new ApiCallRefusedError("not_authorized", refusedTarget.message, hop > 0);
      }
    };
    const result = await guardedFetchChain(
      opts.url,
      { ...opts.init, headers, signal },
      {
        ...(refusedTarget && !gated ? { validateHop: refuseTarget } : {}),
        // A redirect off the allowlist, or one the caller does not follow, is handed back as is
        // (status, `Location`, body), nothing sent to that host, so the caller can fetch a signed
        // URL itself (GitHub Actions logs → blob storage, #2154). Not when the call substitutes a
        // credential into its URL, headers or body: an upstream routinely carries the query string
        // into `Location`, which would hand the agent the substituted value; that hop is refused,
        // its message naming the host only.
        returnRedirect: (url: URL, hop: number, method: string) => {
          refuseTarget(url, hop);
          const followed =
            (!gated || inAllowlist(url)) && (opts.followsRedirect?.(url, method) ?? true);
          if (followed || !substitutesCredential) return !followed;
          const host = redactCredentialHost(url.href, fields);
          warn("Redirect refused (not authorized)", hop, host);
          throw redirectRefused("not_authorized", host);
        },
        ...(gated
          ? {
              validateHop: (url: URL, hop: number) => {
                refuseTarget(url, hop);
                // A later hop off the allowlist never gets here (`returnRedirect`).
                if (inAllowlist(url)) return;
                // The declared entries: a rendered one may be a secret (an exact webhook URL).
                throw new ApiCallRefusedError(
                  "not_authorized",
                  `URL not in authorized_uris allowlist. Allowed: ${declaredUris.join(", ")}`,
                );
              },
              forwardCredentials,
            }
          : {}),
        allowHost: (hostname: string) =>
          !allowAllUris &&
          hostLiterallyAllowlisted(`http://${hostname}/`, declaredUris) &&
          opts.internalHost(hostname),
        sensitiveHeaders: opts.credentialHeaders,
        ...(queryCredential ? { queryCredential } : {}),
        cookies:
          opts.cookies ?? cookieScope(new Map(), opts.integrationId, gated ? declaredUris : null),
        followRedirects: !streamed,
        // A Bun `proxy` resolves the name itself and matches its ACLs on it.
        pinToResolvedAddress: !(opts.init as BunFetchRequestInit).proxy,
        ...(opts.fetchFn ? { fetchImpl: opts.fetchFn } : {}),
        ...(opts.resolveHost ? { resolve: opts.resolveHost } : {}),
      },
    );
    const { response } = result;
    if (!queryCredential) {
      if (!substitutesCredential) return result;
      return { ...result, response: withScrubbedBody(response, response.headers, fields) };
    }
    const mask = queryCredentialMask(queryCredential);
    return {
      ...result,
      response: maskedResponse(response, mask, scrubbedValues(fields, queryCredential)),
      finalUrl: mask(result.finalUrl),
    };
  } catch (err) {
    if (err instanceof ApiCallRefusedError || err instanceof UnsendableValueError) throw err;
    if (!(err instanceof SsrfBlockedError)) {
      throw scrubTransportError(err, scrubbedValues(fields, queryCredential));
    }
    const host = redactCredentialHost(`http://${err.host}/`, fields);
    if (err.reason === "too-many-redirects") {
      // No `cause`: the guard's error names the unredacted host (a templated one is a secret).
      // oxlint-disable-next-line preserve-caught-error
      throw new Error(
        `Too many redirects (>${DEFAULT_MAX_REDIRECTS}) starting at ${opts.targetHost}`,
      );
    }
    if (err.reason === "resolution-failed") {
      if (err.hop > 0) throw redirectRefused("unresolvable", host);
      throw new ApiCallRefusedError(
        "unresolvable",
        `Target host could not be resolved (${opts.targetHost})`,
      );
    }
    if (err.hop > 0) {
      warn("Redirect refused (SSRF)", err.hop, host);
      throw redirectRefused("ssrf", host);
    }
    // Operators read this to find the host an internal API needs listed (`internalHost`).
    warn("Target refused (SSRF)", 0, opts.targetHost);
    throw new ApiCallRefusedError("ssrf", "URL targets a blocked network range");
  }
}
