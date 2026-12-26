// Copyright 2025-2026 Appstrate
// SPDX-License-Identifier: Apache-2.0

/**
 * `guardedFetch` — the single outbound-request primitive for any path whose
 * host comes from a less-trusted input (manifest URLs, OAuth endpoints,
 * webhook targets, configurable model/proxy base URLs, MCP discovery,
 * credential-proxy targets).
 *
 * Two SSRF guards historically coexisted in this codebase: the literal
 * `isBlockedUrl` (string-only, no DNS) and the DNS-rebind-safe
 * `resolveAndCheckHost`. Several outbound surfaces got only the literal guard —
 * or none — so a public hostname whose A record points at 169.254.169.254 (or
 * a `302` to such a name) sailed through. This helper closes that class:
 *
 * - Follows redirects MANUALLY (`redirect: "manual"`) so every hop is checked.
 * - Runs `resolveAndCheckHost` on the initial host AND on every redirect target
 *   (per-hop DNS resolution + blocklist), failing closed.
 * - Enforces the CALLER'S reachability contract on every hop when
 *   `validateHop` is provided: the predicate runs on hop 0 and on every
 *   redirect target BEFORE any request is sent to it, and a throw ABORTS the
 *   whole exchange (an off-contract hop is treated as the attack, never
 *   silently stripped-and-followed). This is how allowlist-scoped callers
 *   (credential proxy `authorized_uris`) extend their allowlist to the full
 *   redirect chain instead of only the initial URL.
 * - Strips credential headers on any cross-origin hop: the builtin
 *   `authorization`/`cookie`/`proxy-authorization` set UNIONED with the
 *   caller's `sensitiveHeaders` (vendor-specific names like `X-Api-Key` that
 *   the primitive cannot know about), unless `forwardCredentials` authorizes that hop.
 * - Rejects non-http(s) schemes and strips userinfo/fragment from redirect
 *   targets (defeats `https://user:pass@…` credential-leak + fragment tricks).
 * - CONNECTS TO THE VALIDATED ADDRESS: under Bun with the global `fetch`, each
 *   hop's request goes to the `pinnedAddress` returned by the guard (URL host
 *   rewritten to the resolved IP) while the logical `Host` header and the TLS
 *   SNI + certificate identity (`tls.serverName`) are preserved. The OS never
 *   re-resolves the name at connect time, so the classic check-then-fetch
 *   DNS-rebind TOCTOU is closed, not merely narrowed.
 *
 * The address pin falls back to a name-based connect (re-opening the
 * documented, narrow re-resolve TOCTOU — still guarded per hop) in exactly
 * these cases:
 * - a caller-injected `fetchImpl` (the seam owns its own transport; Bun's
 *   `tls`/URL-rewrite contract cannot be assumed),
 * - a non-Bun runtime (no `fetch` `tls.serverName` extension to preserve SNI —
 *   pinning without it would break certificate validation),
 * - an operator-trusted host via `allowHost` (blocklist and resolution are
 *   skipped by design, there is nothing to pin),
 * - an IP-literal URL (already its own pin; nothing to rebind).
 *
 * Lives in the leaf `@appstrate/afps-shared` (re-exported by
 * `@appstrate/core/ssrf`) so the platform, sidecar, connect and the standalone
 * `afps` runtime can all share ONE implementation.
 */

import {
  maskQueryCredential,
  withoutQueryCredential,
  withQueryParameter,
  type QueryCredential,
} from "./delivery-http.ts";
import { resolveAndCheckHost, type HostResolver } from "./ssrf-dns.ts";

/**
 * Redirect hops any guarded chain will chase before giving up — the ONE budget
 * in the codebase, and the default of both followers.
 *
 * 10 is the value because the api_call engine walks multi-step OAuth/CAS dances
 * whose session cookie lands on an intermediate 302, and five hops does
 * not always reach the end of one. Nothing is weakened by the raise — every hop
 * is independently DNS-checked, allowlist-checked and credential-stripped, so
 * the cap is a loop/DoS bound, not a trust boundary.
 *
 * Raising a SHARED default for one caller's benefit would be a poor trade, so
 * here is the whole roster it applies to. The callers where a longer chain
 * would be questionable — a signed payload, an inference endpoint, a
 * registration POST — already pin their own budget and are untouched by the
 * value here:
 *
 *   pinned `maxRedirects: 0`, unaffected
 *     - `apps/api/src/modules/webhooks/service.ts` — a signed delivery payload
 *       must never be re-sent to a `Location` target.
 *     - `apps/api/src/services/llm-proxy/core.ts` — an inference endpoint has
 *       no legitimate reason to redirect.
 *     - `packages/connect/src/dcr.ts` — dynamic client registration is a
 *       single POST to a discovered endpoint.
 *
 *   on this default, and all of them multi-step credential exchanges:
 *     - `@appstrate/afps-runtime`'s `fetchApiCall` — every `api_call` path.
 *     - `packages/connect/src/oauth-egress.ts` — OAuth discovery, token
 *       exchange and userinfo.
 *     - `apps/api/src/services/integration-connections.ts` — OAuth
 *       protected-resource metadata discovery.
 *     - `apps/api/src/services/org-models.ts` — model-catalog probes.
 */
export const DEFAULT_MAX_REDIRECTS = 10;

export interface GuardedFetchOptions {
  /** Max redirect hops to follow before giving up. Default {@link DEFAULT_MAX_REDIRECTS}. */
  maxRedirects?: number;
  /**
   * Deadline in ms covering the redirect chain up to the final response's
   * HEADERS, applied when the caller passes no `init.signal`. A hostile host
   * must not be able to hold a hop open indefinitely (slowloris) just because
   * a caller forgot a timeout, so the safe default lives in the primitive.
   * Consuming the returned body is NOT covered — the timer is detached once
   * the response is returned, so slow-but-healthy body reads are never
   * aborted. Default 30_000. Set to 0 to disable.
   */
  timeoutMs?: number;
  /** Injectable resolver for tests. Production omits it. */
  resolve?: HostResolver;
  /**
   * Injectable `fetch` for tests / callers that already own a transport seam
   * (e.g. `login-engine`'s `ctx.fetchImpl`). Production omits it and the global
   * `fetch` is used. Routing an injected fetch THROUGH this primitive keeps the
   * per-hop DNS guard, cross-origin credential/body stripping and scheme checks
   * that a bare `fetchImpl` call would lose. NOTE: an injected fetch disables
   * the address pin (see module doc) — the seam owns the connection.
   */
  fetchImpl?: typeof fetch;
  /**
   * Opt-in predicate for hosts the OPERATOR has explicitly trusted (e.g. an
   * internal IdP on a private address via `EGRESS_ALLOW_INTERNAL_HOSTS`).
   * When it returns true the host blocklist is skipped for that hop, but the
   * manual-redirect discipline (cross-origin body/credential stripping) still
   * applies — so a trusted host that open-redirects cannot forward the secret.
   */
  allowHost?: (host: string) => boolean;
  /** Replaces `isBlockedHost` on each hop's literal and resolved-address checks; pinning stays. */
  blockedHost?: (host: string) => boolean;
  /**
   * Set to `false` to disable connecting to the DNS-validated address and
   * connect by name instead (per-hop guard still runs). Default: pin whenever
   * the runtime supports it. The only known reason to disable is an egress
   * HTTP proxy whose ACLs match on hostname rather than IP.
   */
  pinToResolvedAddress?: boolean;
  /**
   * Caller-owned per-hop reachability contract. Called for EVERY hop —
   * INCLUDING hop 0 — with the logical (userinfo/fragment-stripped) URL,
   * BEFORE any request is sent to that URL and before DNS resolution.
   * Throw to abort the entire exchange: an off-contract redirect target must
   * kill the request, not be followed with stripped credentials — for
   * allowlist-scoped callers the allowlist IS the security boundary and a
   * hop that leaves it is the attack. The thrown error propagates to the
   * caller unwrapped, so callers keep their own error taxonomy and redaction
   * (do NOT embed secrets in the message — the hop URL itself may carry an
   * interpolated credential; redact before throwing).
   */
  validateHop?: (url: URL, hop: number) => void;
  /**
   * Caller-owned "hand it back" predicate for a redirect hop (hop >= 1),
   * called with the logical next URL and the method it would be sent with, BEFORE
   * `validateHop`, DNS resolution or any request to it. Returning true ends the
   * chain: the 3xx response that pointed there is returned as is (status,
   * `Location`, body), unfollowed, and nothing is sent to that URL. Throwing aborts the exchange as
   * `validateHop` does.
   */
  returnRedirect?: (url: URL, hop: number, method: string) => boolean;
  /**
   * Additional header names (case-insensitive) treated as credentials for
   * cross-origin redirect stripping. UNIONED with the builtin
   * `authorization`/`cookie`/`proxy-authorization` set — never a
   * replacement. Callers that inject vendor-specific credential headers
   * (`X-Api-Key`, `X-Auth-Token`, …) MUST list them here, or a cross-origin
   * redirect would carry them to the new origin.
   */
  sensitiveHeaders?: readonly string[];
  /**
   * A credential written as a query parameter of each request, for as long as the credential
   * headers are kept. Every URL a callback or the result carries is without it.
   */
  queryCredential?: QueryCredential;
  /**
   * Per-hop cookie state (afps-runtime's `CookieScope` fits): `capture` gets each hop's
   * Set-Cookie; `header` composes each hop's Cookie over `base` (the caller's Cookie header,
   * null once a cross-origin hop stripped it). Both receive the logical URL, never the pinned one.
   */
  cookies?: {
    header(url: string, base: string | null): string | undefined;
    capture(url: string, setCookieHeaders: string[]): void;
  };
  /** True keeps credential headers, Cookie and body across this origin change (default: strip). */
  forwardCredentials?: (url: URL) => boolean;
  /** `false` returns the first response even when it is a redirect (a single-use body). Default true. */
  followRedirects?: boolean;
  /** Structured logger for blocked/hop events. Values are never secrets. */
  logger?: { warn: (msg: string, meta?: Record<string, unknown>) => void };
}

/** {@link guardedFetchChain}'s result: the terminal response, its logical URL, redirects followed. */
export interface GuardedFetchResult {
  response: Response;
  finalUrl: string;
  hops: number;
  /** False once a hop stripped the credential: the response did not answer the caller's credential. */
  credentialsForwarded: boolean;
}

const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Bun extends `fetch` with a per-request `tls` option (`serverName`,
 * `checkServerIdentity`, …). The address pin depends on `tls.serverName` to
 * keep SNI + certificate identity on the logical hostname while the TCP
 * connection goes to the pinned IP — without it, pinning an https URL would
 * fail certificate validation, so on other runtimes we fall back to a
 * name-based connect. Verified on Bun 1.3.14 and 1.4.2: `tls.serverName` drives
 * both the emitted SNI and the identity check (a mismatching serverName
 * fails with ERR_TLS_CERT_ALTNAME_INVALID).
 */
const runtimeSupportsFetchTls = (globalThis as { Bun?: unknown }).Bun !== undefined;

export class SsrfBlockedError extends Error {
  readonly reason: string;
  readonly host: string;
  /** Hop of the chain that was refused (0 = the initial URL). */
  readonly hop: number;
  constructor(host: string, reason: string, hop = 0) {
    super(`SSRF guard blocked outbound request to host "${host}" (${reason})`);
    this.name = "SsrfBlockedError";
    this.host = host;
    this.reason = reason;
    this.hop = hop;
  }
}

function assertHttp(url: URL, hop: number): void {
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new SsrfBlockedError(url.hostname || url.protocol, "non-http-scheme", hop);
  }
}

function stripUserInfoAndFragment(url: URL): URL {
  const clean = new URL(url.toString());
  clean.username = "";
  clean.password = "";
  clean.hash = "";
  return clean;
}

/**
 * Run the per-hop host guard. Returns the address the hop MUST connect to,
 * or `undefined` when there is nothing to pin (operator-trusted host).
 * Throws {@link SsrfBlockedError} on a blocked host (fail closed).
 */
async function checkHost(
  url: URL,
  hop: number,
  opts?: GuardedFetchOptions,
): Promise<string | undefined> {
  if (opts?.allowHost?.(url.hostname)) return undefined; // operator-trusted host — skip blocklist
  const check = await resolveAndCheckHost(url.hostname, {
    resolve: opts?.resolve,
    isBlockedHostFn: opts?.blockedHost,
  });
  if (check.blocked) {
    opts?.logger?.warn("guardedFetch blocked host", {
      host: url.hostname,
      reason: check.reason,
    });
    throw new SsrfBlockedError(url.hostname, check.reason, hop);
  }
  return check.pinnedAddress;
}

/**
 * SSRF-guarded `fetch` with per-hop DNS re-checking and (under Bun) a real
 * connection pin to the validated address. Signature-compatible with `fetch`
 * for the common `(url, init)` call shape. Manual redirect handling means any
 * `init.redirect` is ignored (always treated as "manual" internally); the
 * returned `Response` is the first non-3xx response.
 */
export async function guardedFetch(
  input: string | URL,
  init?: RequestInit,
  opts?: GuardedFetchOptions,
): Promise<Response> {
  return (await guardedFetchChain(input, init, opts)).response;
}

/** {@link guardedFetch}, also returning the terminal hop's logical URL and the hops followed. */
export async function guardedFetchChain(
  input: string | URL,
  init?: RequestInit,
  opts?: GuardedFetchOptions,
): Promise<GuardedFetchResult> {
  const maxRedirects = opts?.maxRedirects ?? DEFAULT_MAX_REDIRECTS;

  let current = stripUserInfoAndFragment(new URL(typeof input === "string" ? input : input.href));
  assertHttp(current, 0);
  // Hop 0 runs the caller's reachability contract too — the initial URL is
  // just the first hop of the chain, not a privileged one.
  opts?.validateHop?.(current, 0);
  let pinnedAddress = await checkHost(current, 0, opts);

  // Apply a default deadline when the caller supplied no signal of its own, so
  // a single hostile hop cannot hang forever. A caller-provided signal takes
  // precedence (it already encodes the caller's own timeout policy). The timer
  // is cleared once the final response's HEADERS have arrived — it must not
  // stay attached to the returned body stream, or a caller reading a slow but
  // healthy body past the deadline gets aborted mid-transfer.
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  let signal = init?.signal ?? undefined;
  if (!signal && timeoutMs > 0) {
    const deadline = new AbortController();
    deadlineTimer = setTimeout(
      () =>
        deadline.abort(
          new DOMException(`guardedFetch deadline of ${timeoutMs}ms exceeded`, "TimeoutError"),
        ),
      timeoutMs,
    );
    signal = deadline.signal;
  }

  let method = (init?.method ?? "GET").toUpperCase();
  let body = init?.body;
  // Mutable header set for the chain. On a CROSS-ORIGIN redirect we drop the
  // credential headers (browser behaviour) so a `302 → other-host` cannot
  // forward the caller's `Authorization`/`Cookie` to a different origin — even
  // when that origin is a legitimate public host the SSRF host-check allows.
  // The strip set is the builtin trio UNIONED with the caller-declared
  // `sensitiveHeaders` (vendor-specific credential names the primitive cannot
  // know, e.g. an injected `X-Api-Key`).
  const headers = new Headers(init?.headers ?? {});
  const sensitiveHeaderNames = new Set(["authorization", "cookie", "proxy-authorization"]);
  for (const h of opts?.sensitiveHeaders ?? []) sensitiveHeaderNames.add(h.toLowerCase());
  // A caller-supplied Host header is honoured only on the first, unpinned hop
  // (a virtual-host override for the URL the caller chose). On every later or
  // pinned hop the logical URL owns the Host value.
  const callerSetHost = headers.has("host");
  const cookies = opts?.cookies;
  let cookieBase = headers.get("cookie");
  let credentialsForwarded = true;
  const queryCredential = opts?.queryCredential;

  // The address pin requires owning the socket semantics: Bun's `fetch` `tls`
  // extension AND the global fetch (an injected transport seam cannot be
  // assumed to honour either the URL rewrite or the tls option).
  const pinningEnabled =
    runtimeSupportsFetchTls && !opts?.fetchImpl && opts?.pinToResolvedAddress !== false;
  const callerTls = (init as { tls?: Record<string, unknown> } | undefined)?.tls;

  // Drop the request body and the headers that describe it — used both for
  // the standard 303/301/302 → GET rewrite and for the cross-host secret
  // containment below, so the two sites cannot drift (a body-less request
  // carrying a stale Content-Type/Content-Length confuses strict upstreams).
  const dropBody = () => {
    body = undefined;
    for (const h of ["content-type", "content-length", "content-encoding"]) headers.delete(h);
  };

  try {
    for (let hop = 0; hop <= maxRedirects; hop++) {
      // Pin the hop: connect to the validated address, keep the logical
      // hostname on the wire (`Host` header) and in the TLS handshake
      // (`tls.serverName` → SNI + certificate identity). `current` stays the
      // LOGICAL URL — redirect resolution and origin comparisons never see
      // the pinned form.
      const bareHost = current.hostname.replace(/^\[|\]$/g, "");
      const pin = pinnedAddress;
      const applyPin = pinningEnabled && pin !== undefined && pin !== bareHost;
      let requestUrl = current;
      let tlsOverride: Record<string, unknown> | undefined;
      if (applyPin) {
        requestUrl = new URL(current.toString());
        requestUrl.hostname = pin.includes(":") ? `[${pin}]` : pin;
        headers.set("host", current.host);
        if (current.protocol === "https:") {
          tlsOverride = { ...(callerTls ?? {}), serverName: current.hostname };
        }
      } else if (!(hop === 0 && callerSetHost)) {
        // Unpinned hop: let the runtime derive Host from the URL — a Host
        // value pinned for a previous hop must not leak onto this one.
        headers.delete("host");
      }

      if (cookies) {
        const cookie = cookies.header(current.toString(), cookieBase);
        if (cookie) headers.set("cookie", cookie);
        else headers.delete("cookie");
      }

      if (queryCredential && credentialsForwarded) {
        const { name, value } = queryCredential;
        requestUrl = new URL(withQueryParameter(requestUrl.href, name, value));
      }

      const doFetch = opts?.fetchImpl ?? fetch;
      const res = await doFetch(requestUrl.href, {
        ...init,
        method,
        body,
        headers,
        signal,
        redirect: "manual",
        ...(tlsOverride ? { tls: tlsOverride } : {}),
      } as RequestInit);
      cookies?.capture(current.toString(), res.headers.getSetCookie());

      // `fetch` reports opaqueredirect / 3xx: follow manually so each hop is guarded.
      const isRedirect = res.status >= 300 && res.status < 400 && res.headers.has("location");
      if (!isRedirect || opts?.followRedirects === false) {
        return { response: res, finalUrl: current.href, hops: hop, credentialsForwarded };
      }

      if (hop === maxRedirects) {
        throw new SsrfBlockedError(current.hostname, "too-many-redirects", hop);
      }

      const location = res.headers.get("location")!;
      let next = stripUserInfoAndFragment(new URL(location, current));
      if (queryCredential) next = new URL(withoutQueryCredential(next.href, queryCredential));
      assertHttp(next, hop + 1);
      // Standard redirect method/body rewriting, per WHATWG fetch
      // (HTTP-redirect fetch step 11) + RFC 9110 §15.4:
      //   - 301/302 downgrade POST → GET; every OTHER method is preserved.
      //   - 303 downgrades everything except GET/HEAD → GET.
      //   - 307/308 preserve method + body (already dropped above when
      //     crossing a host boundary).
      const toGet =
        ((res.status === 301 || res.status === 302) && method === "POST") ||
        (res.status === 303 && method !== "GET" && method !== "HEAD");
      if (opts?.returnRedirect?.(next, hop + 1, toGet ? "GET" : method) === true) {
        return { response: res, finalUrl: current.href, hops: hop, credentialsForwarded };
      }
      // Caller's reachability contract FIRST (cheap, sync, fail-closed): an
      // off-contract hop aborts the exchange before we even resolve it. A
      // same-origin redirect can walk off an allowlisted PATH while keeping
      // every header and the body — only the caller's predicate can see that.
      opts?.validateHop?.(next, hop + 1);
      const nextPin = await checkHost(next, hop + 1, opts);

      // A downgrade would re-send every secret in cleartext: no allowlist may authorize it.
      const schemeDowngrade = current.protocol === "https:" && next.protocol === "http:";
      if (
        next.origin !== current.origin &&
        (schemeDowngrade || opts?.forwardCredentials?.(next) !== true)
      ) {
        for (const h of sensitiveHeaderNames) headers.delete(h);
        cookieBase = null;
        credentialsForwarded = false;
        // The upstream may have nested its own URL, credential included, in a `return_to=`.
        if (queryCredential) next = new URL(maskQueryCredential(next.href, queryCredential));
        // A 307/308 preserves method+body by spec, but re-sending a
        // secret-bearing request body (OAuth `client_secret`/`refresh_token`,
        // a signed webhook payload) to a DIFFERENT HOST is the same
        // credential-leak class as forwarding the `Authorization` header —
        // and header-stripping alone does not cover it. The boundary is the
        // HOST, not the origin: a same-host scheme/port upgrade (http→https
        // behind a TLS-terminating proxy — routine for allowlisted internal
        // IdPs) keeps the body, matching browser 307/308 behaviour; the one
        // same-host case still dropped is an https→http DOWNGRADE, which
        // would re-send the secret in cleartext.
        //
        // When the caller declared a `validateHop` contract the request is a
        // credential-bearing exchange by definition (that is why the caller
        // scoped it), so every origin change reaching this branch drops the
        // body, the same-host scheme/port cases included. An origin
        // `forwardCredentials` accepts never reaches it (short of a
        // downgrade): a 307/308 there keeps the body with the credentials.
        const hasHopContract = opts?.validateHop !== undefined;
        if (
          body !== undefined &&
          (next.hostname !== current.hostname || schemeDowngrade || hasHopContract)
        ) {
          opts?.logger?.warn("guardedFetch dropped request body on cross-host redirect", {
            status: res.status,
            fromHost: current.hostname,
            toHost: next.hostname,
            downgrade: schemeDowngrade,
          });
          dropBody();
        }
      }

      if (toGet) {
        method = "GET";
        dropBody();
      }
      // A `ReadableStream` body is single-use: hop 0 consumed it, so any hop
      // that PRESERVES the body is about to re-send a locked stream. The
      // runtime answers that with an opaque `TypeError: body already used`
      // from inside `fetch`, naming neither the redirect nor the stream.
      //
      // Fail loudly instead of dropping the body: a bodyless PUT the caller
      // never made, sent silently, is the worse outcome — that is the exact
      // shape the 301/302 conformance fix removed. Nothing replayable is
      // affected (string / `Uint8Array` / `FormData` bodies re-send fine), and
      // a hop that DROPS the body (`toGet` above, or the cross-host containment
      // below) never gets here.
      if (body instanceof ReadableStream) {
        throw new TypeError(
          `guardedFetch cannot follow a ${res.status} redirect to ${next.origin}: the request ` +
            `body is a ReadableStream and was already consumed by the previous hop. Buffer the ` +
            `body before the call, or pass maxRedirects: 0 and handle the redirect yourself.`,
        );
      }
      current = next;
      pinnedAddress = nextPin;
      // Drain the redirect response body so the connection can be reused.
      await res.body?.cancel().catch(() => {});
    }
  } finally {
    if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
  }

  // Unreachable — loop either returns or throws.
  throw new SsrfBlockedError(current.hostname, "redirect-loop", maxRedirects);
}
