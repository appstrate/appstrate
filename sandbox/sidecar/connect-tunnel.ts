// SPDX-License-Identifier: Apache-2.0

/**
 * Shared HTTP CONNECT-tunnel primitives.
 *
 * Both a runner's own forward proxy (`network: "proxy"`) and the
 * per-connection plain egress listener ({@link createIntegrationEgressListener})
 * terminate `CONNECT host:port` and relay absolute-form `http://`
 * requests. This module is the ONE implementation of the mechanical parts they
 * share; the SSRF policy and the choice of an upstream proxy stay in each caller.
 */

import { request as httpRequest } from "node:http";
import type { IncomingMessage, RequestOptions, ServerResponse } from "node:http";
import { connect as netConnect } from "node:net";
import type { Socket } from "node:net";

import { API_CALL_TIMEOUT_MS, HOP_BY_HOP_HEADERS } from "@appstrate/afps-runtime/resolvers";

/** RFC 9209 §2.3 error type of a refusal a sidecar listener answers itself. */
export type ProxyRefusal = "http_request_denied" | "destination_ip_prohibited" | "dns_error";

/** RFC 9209 `Proxy-Status` member of a refusal the sidecar answered (the platform's is `appstrate`). */
export function proxyStatus(error: ProxyRefusal): string {
  return `appstrate-sidecar; error=${error}`;
}

/** A refused `CONNECT`'s whole answer, written before the socket is destroyed. */
export function connectRefusal(error: ProxyRefusal): string {
  return (
    "HTTP/1.1 403 Forbidden\r\n" +
    `Proxy-Status: ${proxyStatus(error)}\r\n` +
    "Content-Length: 0\r\nConnection: close\r\n\r\n"
  );
}

/** Idle window after which a relayed tunnel is torn down (no data flowing). */
const TUNNEL_IDLE_TIMEOUT_MS = 120_000; // 2 min
/** Max time to wait for the upstream TCP connection to establish. */
const TUNNEL_CONNECT_TIMEOUT_MS = 10_000;

/**
 * Parse a CONNECT target (`host:port`, IPv6 `[::1]:443`, or bare `host`).
 * Returns `null` on a malformed target: empty host, missing `]`, or a port
 * that is not 1–65535 in plain digits. Port defaults to 443 only when absent.
 */
export function parseConnectTarget(target: string): { host: string; port: number } | null {
  let host: string;
  let rawPort: string | undefined;
  if (target.startsWith("[")) {
    const closeBracket = target.indexOf("]");
    if (closeBracket === -1) return null;
    host = target.slice(1, closeBracket);
    const rest = target.slice(closeBracket + 1);
    if (rest && !rest.startsWith(":")) return null;
    rawPort = rest ? rest.slice(1) : undefined;
  } else {
    const colonIdx = target.lastIndexOf(":");
    host = colonIdx === -1 ? target : target.slice(0, colonIdx);
    rawPort = colonIdx === -1 ? undefined : target.slice(colonIdx + 1);
  }
  const port = rawPort === undefined ? 443 : /^\d{1,5}$/.test(rawPort) ? Number(rawPort) : 0;
  if (!host || port < 1 || port > 65535) return null;
  return { host, port };
}

/**
 * `net.connect` with a connect-establishment timeout — destroys the socket
 * (surfacing an error) if the TCP handshake doesn't complete in time. Half-open
 * allowed: the peer's FIN leaves this side writable.
 */
export function netConnectWithTimeout(
  port: number,
  host: string,
  onConnect: () => void,
  timeoutMs = TUNNEL_CONNECT_TIMEOUT_MS,
): Socket {
  const socket = netConnect({ port, host, allowHalfOpen: true }, () => {
    clearTimeout(timer);
    onConnect();
  });
  const timer = setTimeout(() => {
    socket.destroy(new Error(`Connect timeout after ${timeoutMs}ms to ${host}:${port}`));
  }, timeoutMs);
  socket.on("close", () => clearTimeout(timer));
  return socket;
}

/**
 * Tie `to` to `from`: a close ends `to` once flushed then destroys it; an error, or a close while
 * `to` is still dialing, destroys it at once.
 */
function closeWith(from: Socket, to: Socket): void {
  from.on("error", () => to.destroy());
  from.once("close", () => {
    if (to.connecting) to.destroy();
    else if (!to.destroyed) to.end(() => to.destroy());
  });
}

/** {@link closeWith} both ways: wire it when the second socket is dialed. */
export function tieSockets(s1: Socket, s2: Socket): void {
  closeWith(s1, s2);
  closeWith(s2, s1);
}

/** Destroy both sockets once either has been idle for `idleMs`, half-open or not. */
export function destroyBothWhenIdle(s1: Socket, s2: Socket, idleMs = TUNNEL_IDLE_TIMEOUT_MS): void {
  const destroyBoth = () => {
    s1.destroy();
    s2.destroy();
  };
  s1.setTimeout(idleMs, destroyBoth);
  s2.setTimeout(idleMs, destroyBoth);
}

/**
 * Blind bidirectional relay with an idle timeout. A FIN is relayed as a FIN (`pipe()` ends the
 * other side), so each direction closes on its own; teardown is {@link tieSockets}' job.
 */
export function relaySockets(s1: Socket, s2: Socket, idleMs?: number): void {
  s1.pipe(s2);
  s2.pipe(s1);
  destroyBothWhenIdle(s1, s2, idleMs);
}

/** Message headers minus the hop-by-hop set and the names `Connection` lists (RFC 9110 §7.6.1). */
export function withoutHopByHop(
  raw: IncomingMessage["headers"],
): Record<string, string | string[] | undefined> {
  const listed = (raw.connection ?? "").split(",").map((h) => h.trim().toLowerCase());
  const hopByHop = new Set([...HOP_BY_HOP_HEADERS, ...listed.filter(Boolean)]);
  return Object.fromEntries(
    Object.entries(raw).filter(([key]) => !hopByHop.has(key.toLowerCase())),
  );
}

/**
 * Relay `req` upstream and the answer back, minus hop-by-hop headers; failure, 101 or, with
 * `refuseProxyAuth`, a 407 → 502.
 */
export function forwardHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  options: RequestOptions,
  onError: (err: Error) => void,
  {
    timeoutMs = API_CALL_TIMEOUT_MS,
    refuseProxyAuth = false,
  }: { timeoutMs?: number; refuseProxyAuth?: boolean } = {},
): void {
  // Failed or cancelled: either way, nothing more is reported or written.
  let settled = false;
  const fail = (err: Error) => {
    if (settled) return;
    settled = true;
    onError(err);
    if (res.headersSent) return void res.destroy();
    res.writeHead(502);
    res.end("Proxy error");
  };
  let proxyReq: ReturnType<typeof httpRequest>;
  try {
    // Throws on a header value Bun's server parser accepted but its client refuses (e.g. `\x7f`).
    proxyReq = httpRequest(options, (proxyRes) => {
      if (refuseProxyAuth && proxyRes.statusCode === 407) {
        proxyRes.resume();
        return fail(new Error("upstream proxy answered 407"));
      }
      res.writeHead(proxyRes.statusCode ?? 502, withoutHopByHop(proxyRes.headers));
      proxyRes.pipe(res);
    });
  } catch (err) {
    req.resume();
    return fail(err instanceof Error ? err : new Error(String(err)));
  }
  proxyReq.setTimeout(timeoutMs, () => {
    proxyReq.destroy(new Error(`Request timeout after ${timeoutMs}ms`));
  });
  // Unheard, a 101 leaves `res` unanswered and the client waiting for good.
  proxyReq.on("upgrade", (_upgradeRes, socket: Socket) => {
    socket.destroy();
    fail(new Error("upstream switched protocols"));
  });
  req.on("error", () => proxyReq.destroy());
  // The client left before the whole answer: cancel the upstream request, silently.
  res.on("close", () => {
    if (res.writableFinished) return;
    settled = true;
    proxyReq.destroy();
  });
  proxyReq.on("error", fail);
  req.pipe(proxyReq);
}
