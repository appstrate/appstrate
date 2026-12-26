// SPDX-License-Identifier: Apache-2.0

/**
 * Primitives of the platform's credential proxy (`apps/api/src/services/credential-proxy/core.ts`,
 * behind the `/api/credential-proxy/proxy` route and a run's `api_call`): the injected
 * credential, and the upstream response headers never relayed to the caller
 * (`Set-Cookie` among them).
 *
 * The LLM-stream bounds live here too ({@link withIdleBound}, {@link STREAM_IDLE},
 * {@link DEFAULT_LLM_STREAM_IDLE_TIMEOUT_MS}, {@link DEFAULT_LLM_FIRST_RESPONSE_TIMEOUT_MS}),
 * read by the platform LLM gateway (`apps/api/src/services/llm-proxy/`).
 */

import {
  HOP_BY_HOP_HEADERS,
  planHttpDeliveryInjection,
  type HttpDeliveryInjectionDecision,
  type HttpDeliveryPlan,
} from "@appstrate/afps-runtime/resolvers";
import { assertHttpFieldValue } from "@appstrate/afps-shared/delivery-http";

/**
 * What the platform's credential proxy injects from: built by
 * `buildProxyCredentialsPayload` (`./integration-credentials.ts`) for the
 * proxy's resolver (`apps/api/src/services/credential-proxy/integration-resolver.ts`).
 * It never crosses a wire: the sidecar fetches `IntegrationCredentialsWire`.
 *
 * Lives in `proxy-primitives.ts` (not a `@appstrate/db`-importing module) so
 * it is read without pulling in the DB layer.
 */
export interface ProxyCredentialsPayload {
  /** Credential fields keyed by name (e.g. `access_token`, `api_key`, `subdomain`, ...). */
  credentials: Record<string, string>;
  /** URL allowlist per AFPS §7.9 — `null` or empty authorizes nothing unless `allowAllUris`. */
  authorizedUris: string[] | null;
  /** When true, skip allowlist enforcement (still block private/internal ranges). */
  allowAllUris: boolean;
  /**
   * What the proxy injects, or null: the agent then supplies its own auth through `{{var}}`
   * substitution. Pinned server-side so the agent cannot alter it.
   */
  delivery: HttpDeliveryPlan | null;
  /** Revision of the stored credential these fields came from: a verdict on the call names it. */
  credentialRevision?: string;
}

/**
 * Decide what `plan` injects in `request`, and write a header credential onto its
 * `headers` in-place. The platform credential replaces what the caller wrote there
 * by default; the caller's is preserved only when the manifest explicitly declares
 * `allow_server_override: true`. A header credential that is no HTTP field value
 * throws `InvalidHeaderValueError` (`@appstrate/afps-shared/delivery-http`). A query
 * credential is only decided: `runApiCall` writes it on the requests it sends.
 */
export function applyHttpDelivery(
  request: { url: string; headers: Headers },
  plan: HttpDeliveryPlan | null,
): HttpDeliveryInjectionDecision {
  if (!plan) return { kind: "none" };
  const { url, headers } = request;
  const decision = planHttpDeliveryInjection(plan, { url, headerNames: [...headers.keys()] });
  if (decision.kind !== "inject" || decision.in !== "header") return decision;
  assertHttpFieldValue(decision.name, decision.value);
  headers.set(decision.name, decision.value);
  return decision;
}

/**
 * Clone an UPSTREAM RESPONSE's headers for relay downstream, dropping the
 * headers a proxy must not forward: RFC 7230 hop-by-hop headers plus
 * `content-encoding`/`content-length`. Bun's `fetch` auto-decompresses the
 * body, so a forwarded `content-encoding: gzip` would tell the caller to
 * inflate plaintext (ZlibError / opaque connection error), and the original
 * `content-length` described the now-stale compressed payload — the re-wrapped
 * `Response` recomputes length from the decompressed body. `extraSkip` drops
 * additional entrypoint-specific transport headers (e.g. `x-stream-*`).
 * Preserves the original header casing.
 */
export function stripUpstreamResponseHeaders(src: Headers, extraSkip?: Set<string>): Headers {
  const out = new Headers();
  src.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower)) return;
    if (lower === "content-encoding" || lower === "content-length") return;
    if (extraSkip?.has(lower)) return;
    out.set(key, value);
  });
  return out;
}

/**
 * Default bound on INTER-CHUNK silence once an LLM stream is flowing: how long
 * the upstream may say nothing between two body chunks before a proxy declares
 * the stream dead. The platform LLM gateway starts from this value, under the
 * operator override `LLM_PROXY_STREAM_IDLE_TIMEOUT_MS`.
 *
 * This is the bound that fixes the reported bug. Pi's SDK passes a `timeoutMs`
 * down to its provider adapters, but not every adapter bounds silence between
 * two chunks with it (`mistral-conversations` bounds the response headers only;
 * grep `timeoutMs` in `@earendil-works/pi-ai/dist/api/*.js`). A stalled stream on such a shape is bounded by
 * nothing tighter than the proxy's absolute cap, and the run dies on its
 * wall-clock watchdog with no error to show the user. An Appstrate-owned proxy
 * is the only provider-agnostic place that covers every shape.
 *
 * 120 s, i.e. deliberately looser than the first-response (TTFB)
 * bound: once a provider has started streaming, a long pause is a real (if
 * rare) event — extended-thinking blocks and large parallel tool-call payloads
 * routinely buy 15-45 s of silence, and a provider-side retry can stretch that.
 * 120 s is ~3x the worst honest gap while still leaving the shortest run budget
 * (300 s) room to report the failure and for the agent to retry once.
 */
export const DEFAULT_LLM_STREAM_IDLE_TIMEOUT_MS = 120_000;

/**
 * Default bound on how long an LLM upstream may take to return its response HEADERS on a
 * streaming call, for every hop that bounds one: the platform LLM gateway, and a loop the
 * platform hosts in process. A provider asked for `stream: true` emits
 * its first frame within seconds; 60 s is about 10x the worst honest TTFB observed, still far
 * under the shortest run budget. Each hop reads its own operator override.
 */
export const DEFAULT_LLM_FIRST_RESPONSE_TIMEOUT_MS = 60_000;

/**
 * Resolution marker for {@link withIdleBound} — a value, not a rejection, so
 * the caller's genuine upstream-error path keeps its own `catch`.
 */
export const STREAM_IDLE = Symbol("llm-stream-idle");

/**
 * Bound a PENDING stream read by an inter-chunk idle deadline.
 *
 * Takes the promise rather than the reader/iterator on purpose: the timer must
 * be created at the moment the read starts and cleared the moment it settles,
 * so it measures only the window in which the consumer has asked for a chunk
 * and the upstream has not produced one. Callers must therefore invoke it from
 * inside `pull` (or per loop turn), never install it as a stream-level
 * watchdog: a timer that keeps running between pulls would kill a merely SLOW
 * CONSUMER on a perfectly healthy upstream.
 *
 * Any pending promise of that shape works — `reader.read()` on a
 * `ReadableStream`, `iterator.next()` on an async generator.
 *
 * Returns {@link STREAM_IDLE} on expiry (never rejects for it); a genuine read
 * rejection still propagates untouched.
 *
 * What each caller does ON expiry deliberately differs, so that decision stays
 * at the call sites and this helper only reports the fact.
 */
export async function withIdleBound<T>(
  read: Promise<T>,
  idleTimeoutMs: number,
): Promise<T | typeof STREAM_IDLE> {
  // If the timer wins the race, `read` is still pending; a later rejection
  // would land as a process-level unhandled rejection with nobody left to
  // catch it. Attach a no-op handler now — the value is already discarded.
  read.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read,
      new Promise<typeof STREAM_IDLE>((resolve) => {
        timer = setTimeout(() => resolve(STREAM_IDLE), idleTimeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
