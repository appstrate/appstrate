// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * Wire format for `api_call` upstream-response metadata threaded
 * back over MCP — shared between the platform's serializer (its `api_call`
 * tool source) and the runtime-side parser (`@appstrate/runner-pi`).
 *
 * The MCP `api_call` tool's `CallToolResult` carries the upstream
 * payload via `content[]` (text or `resource_link`). HTTP status and
 * response headers are out-of-band on `_meta`, under the namespaced
 * key {@link UPSTREAM_META_KEY}.
 *
 * Why this lives in `@appstrate/mcp-transport`: the serializer and the
 * parser both already depend on it for the MCP wire-format adapter. Hosting
 * the constants + types here keeps both sides in lockstep without
 * duplicating definitions or adding a parity test.
 *
 * Allowlist rationale: we never ship `set-cookie` (state-bearing
 * cookies are owned by the platform's cookie jar, not the agent),
 * `www-authenticate` (the platform answers auth challenges itself),
 * or any header that could let a
 * malicious upstream influence the agent's runtime configuration.
 * Everything required by Google-resumable / S3-multipart / tus /
 * Microsoft-Graph upload protocols is on the list, plus a small set of
 * caching headers useful for general-purpose flows.
 */

/**
 * MCP `_meta` key under which the platform packages upstream HTTP
 * status + response headers. Namespaced to avoid colliding with
 * vendor-specific or future SDK-defined `_meta` keys.
 *
 * AFPS (Phase F1): reverse-DNS namespace — `_meta` keys must be
 * either a single bare token or a reverse-DNS prefix (RFC §2.2 / Appendix
 * B). The canonical form is `"dev.appstrate/upstream"`.
 */
export const UPSTREAM_META_KEY = "dev.appstrate/upstream";

/**
 * Headers the platform is willing to forward AND the runtime is willing
 * to consume. Lowercase comparison; outgoing keys are also lowercased
 * so the resolver / agent never see casing variance.
 *
 * Defence-in-depth: the runtime-side parser re-applies this allowlist
 * on parse so a misbehaving producer can't slip a header
 * through.
 */
export const UPSTREAM_HEADER_ALLOWLIST = new Set<string>([
  // HTTP infrastructure
  "content-type",
  "content-length",
  "content-encoding",
  "content-language",
  "content-disposition",
  "content-range",
  "accept-ranges",
  "cache-control",
  "etag",
  "last-modified",
  "expires",
  "vary",
  "retry-after",
  "link",
  // Redirects + session URLs (Google resumable, Microsoft Graph)
  "location",
  // tus protocol headers
  "upload-offset",
  "upload-length",
  "upload-expires",
  "upload-metadata",
  "tus-resumable",
  "tus-extension",
  "tus-version",
  "tus-max-size",
  "tus-checksum-algorithm",
  // S3 / GCS multipart
  "x-amz-version-id",
  "x-amz-request-id",
  "x-amz-id-2",
  "x-amz-server-side-encryption",
  "x-goog-generation",
  "x-goog-metageneration",
  "x-goog-stored-content-length",
  // Range / partial-content
  "range",
  // Throttling / rate limits (useful for adaptive backoff)
  "x-ratelimit-limit",
  "x-ratelimit-remaining",
  "x-ratelimit-reset",
]);

/**
 * Serialised upstream metadata, on every `api_call` `CallToolResult` the upstream answered:
 * `status` is the upstream HTTP code, `headers` the allowlisted projection. A call the platform
 * refuses or fails itself (a pre-flight refusal, a timeout, an unreachable upstream) has no result:
 * the tool call fails with the platform's code and message.
 */
export interface UpstreamMeta {
  /** Upstream HTTP status code. */
  status: number;
  /** Lowercased, allowlisted upstream response headers. */
  headers: Record<string, string>;
  /**
   * Scopes the upstream's `WWW-Authenticate` challenge asks for, on a 401 or a 403
   * `insufficient_scope`. The raw header is never forwarded: its `realm` and
   * `error_description` are server-controlled text.
   */
  required_scopes?: string[];
  /** The platform cut the body at its response size limit. */
  truncated?: true;
}

/**
 * The line that tells the model an `api_call`'s status, its failure code when it has one, and
 * the scopes the upstream asked for, as a quoted space-separated list (RFC 6750): a scope token
 * holds no space, quote or backslash, so the quotes bound the list. `location` is where an
 * unfollowed redirect points, as the upstream wrote it; `retryAfter`, the seconds it asks to wait.
 */
export function apiCallStatusLine(
  status: number,
  {
    code,
    requiredScopes,
    location,
    retryAfter,
  }: {
    code?: string;
    requiredScopes?: readonly string[];
    location?: string;
    retryAfter?: number;
  } = {},
): string {
  const fields = [
    `status=${status}`,
    ...(code ? [`code=${code}`] : []),
    ...(requiredScopes?.length ? [`required_scopes="${requiredScopes.join(" ")}"`] : []),
    ...(location ? [`location=${JSON.stringify(location)}`] : []),
    ...(retryAfter !== undefined ? [`retry_after=${retryAfter}`] : []),
  ];
  return `[api_call ${fields.join(" ")}]`;
}

/**
 * `_meta` key the platform sets to `true` on a tool result it relays from a third party as is: an
 * integration's own, whether an agent called its tool or an outside MCP client did. Nothing in such a
 * result was written by the platform, so a client that trusts the platform's own payloads (the
 * chat's connect cards) trusts none of it. The platform's answers beside it (its refusals, an
 * `api_call` batch) never carry it.
 */
const RELAYED_RESULT_META_KEY = "dev.appstrate/relayed";

/** `result` marked {@link RELAYED_RESULT_META_KEY}, its other `_meta` keys kept: a relay's claim to the key is overwritten. */
export function markRelayedResult<T extends { _meta?: unknown }>(result: T): T {
  const meta =
    typeof result._meta === "object" && result._meta !== null && !Array.isArray(result._meta)
      ? (result._meta as Record<string, unknown>)
      : {};
  return { ...result, _meta: { ...meta, [RELAYED_RESULT_META_KEY]: true } };
}

/** Whether `result` is marked {@link RELAYED_RESULT_META_KEY}. */
export function isRelayedResult(result: { _meta?: unknown }): boolean {
  const meta = result._meta;
  return (
    typeof meta === "object" &&
    meta !== null &&
    (meta as Record<string, unknown>)[RELAYED_RESULT_META_KEY] === true
  );
}
