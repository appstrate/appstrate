// SPDX-License-Identifier: Apache-2.0

/**
 * The one HTTP relay of the module, used at both of its hops:
 *
 *   platform process ──(platform forwarder, ../control-forwarder.ts)──▶ daemon
 *   daemon ──(control route, ./server.ts)──▶ the guest sidecar's control port
 *
 * It is not a generic proxy. The caller names the upstream origin from its
 * own state (never from the request); the request contributes a path that
 * {@link controlSubpath} has checked, its query string, its method from a
 * fixed set, a filtered header set and its body. What it refuses:
 *
 *   - CONNECT, TRACE and any method outside {@link RELAYED_METHODS};
 *   - a protocol upgrade (WebSocket or otherwise): `Upgrade` is a 400;
 *   - a path that is not a plain path: an empty segment (`//`), a dot
 *     segment, a backslash, a percent-encoded `/`, `\`, `.` or NUL — the
 *     server would decode them into a different path than the one checked;
 *   - the request's own framing (`Content-Length`, `Transfer-Encoding`),
 *     `Host`, the hop-by-hop headers and every header `Connection` names:
 *     the upstream request is framed anew by `fetch`, so no smuggling
 *     ambiguity crosses a hop, and `Host` cannot steer anything;
 *   - following a redirect: a 3xx goes back to the caller as it came.
 *
 * Bodies stream both ways (`duplex: "half"`, response body passed through).
 * The upstream request ends with whichever comes first: the client going
 * away (which is how a cancelled tool call reaches the guest) or the
 * sandbox's own signal, aborted when the sandbox stops — a stopped guest
 * sends no FIN, so without it an open stream would hang on both hops.
 */

import { getErrorMessage } from "@appstrate/core/errors";

const RELAYED_METHODS: ReadonlySet<string> = new Set([
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
]);

/** Never forwarded, either direction (RFC 9110 §7.6.1), plus the framing and the hop's own credential. */
const HOP_HEADERS: ReadonlySet<string> = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
  // The bearer of THIS hop (daemon token): never carried to the next one.
  "authorization",
]);

/**
 * One path segment as the relay forwards it: RFC 3986 `pchar`s, with `%`
 * escapes other than the ones a server would decode into a separator, a dot
 * or a NUL. The segments `.` and `..` are refused by the caller.
 */
const SEGMENT_RE = /^(?:[A-Za-z0-9\-._~!$&'()*+,;=:@]|%(?![2][fFeE]|[5][cC]|00)[0-9A-Fa-f]{2})+$/;

/**
 * The sidecar path a relay request addresses: `pathname` minus `prefix`,
 * `"/"` when nothing follows it, `null` when the pathname does not start
 * with exactly `prefix` or what follows is not a plain path (see the module
 * doc). `pathname` is the raw, still-encoded path of the request URL.
 */
export function controlSubpath(pathname: string, prefix: string): string | null {
  if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) return null;
  const rest = pathname.slice(prefix.length);
  if (rest === "" || rest === "/") return "/";
  const segments = rest.slice(1).split("/");
  // A trailing slash leaves one empty last segment; any other empty one is `//`.
  const last = segments.length - 1;
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!;
    if (segment === "" && i === last) continue;
    if (segment === "." || segment === ".." || !SEGMENT_RE.test(segment)) return null;
  }
  return rest;
}

/** The forwarded header set: hop-by-hop, framing and every `Connection`-named header dropped. */
function forwardedHeaders(source: Headers, add: Record<string, string> = {}): Headers {
  const named = new Set(
    (source.get("connection") ?? "")
      .split(",")
      .map((token) => token.trim().toLowerCase())
      .filter(Boolean),
  );
  const out = new Headers();
  source.forEach((value, key) => {
    const name = key.toLowerCase();
    if (HOP_HEADERS.has(name) || named.has(name)) return;
    out.append(key, value);
  });
  for (const [key, value] of Object.entries(add)) out.set(key, value);
  return out;
}

export type RelayFetch = (
  input: string,
  init: RequestInit & { unix?: string; decompress?: boolean },
) => Promise<Response>;

export interface RelayTarget {
  /** `scheme://host:port`, from the relaying side's own state — never from the request. */
  origin: string;
  /** Path the checked sidecar path is appended to (`""` at the guest, the daemon route at the platform). */
  pathPrefix: string;
  /** Headers this hop adds (the daemon bearer on the platform → daemon hop). */
  headers?: Record<string, string>;
  /** Unix socket the origin is dialled through, when the daemon listens on one. */
  unix?: string;
  /** The sandbox's signal: aborted when it stops, which cuts every stream open to it. */
  signal?: AbortSignal;
  /**
   * One connection per relayed request, closed with it. The guest hop sets
   * it: a guest address is reused by the next sandbox given the same
   * subnet, so no pooled connection may outlive the request it carried.
   */
  freshConnection?: boolean;
}

/**
 * The refusal (a ready `Response`) of a request the relay does not carry,
 * or `null` when it may go on. The path check is the caller's
 * ({@link controlSubpath}): it alone knows its route's prefix.
 */
export function relayRefusal(request: Request): Response | null {
  if (!RELAYED_METHODS.has(request.method)) {
    return Response.json({ error: `method ${request.method} is not relayed` }, { status: 405 });
  }
  if (request.headers.has("upgrade")) {
    return Response.json({ error: "protocol upgrades are not relayed" }, { status: 400 });
  }
  return null;
}

/**
 * Relay `request` to `target`, `subpath` being the already-checked sidecar
 * path. A failure to reach the upstream is a 502 naming nothing but the
 * failure — never a header value, never a token.
 */
export async function relay(
  request: Request,
  subpath: string,
  target: RelayTarget,
  fetchFn: RelayFetch = (input, init) => fetch(input, init),
  onUpstreamError?: (message: string) => void,
): Promise<Response> {
  const search = new URL(request.url).search;
  const hasBody = request.method !== "GET" && request.method !== "HEAD" && request.body !== null;
  const signal = target.signal ? AbortSignal.any([request.signal, target.signal]) : request.signal;
  let upstream: Response;
  try {
    upstream = await fetchFn(`${target.origin}${target.pathPrefix}${subpath}${search}`, {
      method: request.method,
      headers: forwardedHeaders(request.headers, target.headers),
      ...(hasBody ? { body: request.body, duplex: "half" } : {}),
      redirect: "manual",
      // Bytes verbatim: the response keeps its own Content-Encoding.
      decompress: false,
      signal,
      ...(target.unix ? { unix: target.unix } : {}),
      ...(target.freshConnection ? { keepalive: false } : {}),
    } as RequestInit & { unix?: string; decompress?: boolean });
  } catch (err) {
    if (request.signal.aborted) {
      return Response.json({ error: "client closed the request" }, { status: 499 });
    }
    if (target.signal?.aborted) {
      return Response.json({ error: "sandbox stopped" }, { status: 404 });
    }
    onUpstreamError?.(getErrorMessage(err));
    return Response.json({ error: "sandbox control port unreachable" }, { status: 502 });
  }
  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: forwardedHeaders(upstream.headers),
  });
}
