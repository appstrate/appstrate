// SPDX-License-Identifier: Apache-2.0

import { createServer as createHttpServer } from "node:http";
import type { Socket } from "node:net";
import type {
  IncomingMessage,
  ServerResponse,
  Server as HttpServer,
  RequestOptions,
} from "node:http";
import {
  isBlockedHost,
  resolveAndCheckHost,
  peerAddress,
  peerAdmitted,
  type HostResolver,
  type PeerCheck,
} from "./helpers.ts";
import {
  connectRefusal,
  forwardHttpRequest,
  parseConnectTarget,
  proxyStatus,
  netConnectWithTimeout,
  relaySockets,
  tieSockets,
  withoutHopByHop,
  type ProxyRefusal,
} from "./connect-tunnel.ts";
import { logger } from "./logger.ts";
import { redactUrlForLog } from "./redact.ts";
import type { UpstreamProxy } from "@appstrate/afps-shared/upstream-proxy";

const UPSTREAM_CONNECT_REPLY_TIMEOUT_MS = 30_000;

export interface ForwardProxyEvent {
  kind: "request-forwarded" | "tunnel-opened" | "request-refused" | "tunnel-refused";
  /** `host:port` dialled, or the refused target (never a query). */
  target: string;
  reason?: "peer-not-allowed";
  peer?: string;
}

/**
 * One runner's forward proxy (a spec declaring `network: "proxy"`): its own listener, admitting
 * that runner alone, refusing every internal address (the platform API included), and chaining
 * through the instance's upstream proxy (`PROXY_URL`) when one is set.
 */
interface ForwardProxyDeps {
  /** Each destination dialled (directly or through the upstream proxy) and each refused peer. */
  onEvent?: (event: ForwardProxyEvent) => void;
  /** The instance's `PROXY_URL`: every target leaves through it, no direct fallback. */
  upstreamProxy: UpstreamProxy | null;
  upstreamReplyTimeoutMs?: number;
  /** `0` picks an ephemeral port. */
  listenPort: number;
  listenHost: string;
  isBlockedHostFn?: typeof isBlockedHost; // injectable for testing pass-through
  /**
   * Injectable DNS resolver for the rebind guard (tests stub it; production
   * uses the system resolver). Only consulted for non-IP-literal targets on
   * the DIRECT paths — upstream-proxy-chained traffic resolves remotely.
   */
  resolveHostFn?: HostResolver;
  /** Admits the owning runner only: no other runner borrows its egress. */
  isPeerAllowed: PeerCheck;
}

/** `host:port`, an IPv6 literal bracketed. */
function hostPort(host: string, port: number): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]:${port}` : `${host}:${port}`;
}

export interface ForwardProxyResult {
  server: HttpServer;
  ready: Promise<void>; // resolves when the port is bound, rejects if it cannot be (EADDRINUSE)
  address: () => { port: number; host: string };
}

export function createForwardProxy(deps: ForwardProxyDeps): ForwardProxyResult {
  const { listenPort, listenHost } = deps;
  const isBlockedHostFn = deps.isBlockedHostFn ?? isBlockedHost;
  const resolveHostFn = deps.resolveHostFn;
  const upstreamReplyTimeoutMs = deps.upstreamReplyTimeoutMs ?? UPSTREAM_CONNECT_REPLY_TIMEOUT_MS;

  const MAX_CONNECT_HEADER_SIZE = 16_384; // 16 KB — CONNECT response headers should be tiny

  const upstream = deps.upstreamProxy;
  const emit = deps.onEvent ?? (() => {});

  /** Always-on SSRF blocklist (private ranges, link-local, metadata, the platform, …). */
  function isAllowedTarget(hostname: string): boolean {
    return !isBlockedHostFn(hostname.toLowerCase());
  }

  /**
   * DNS-rebind guard for the DIRECT egress paths (resolve-and-pin): a DNS
   * name whose A/AAAA record points inside (10.x, 169.254.169.254, …) passes
   * the literal `isAllowedTarget` check but must NOT reach the boundary.
   * Returns the address to connect to — the PINNED resolved IP for DNS names
   * (so the actual connect can't re-resolve to a different answer), the
   * literal itself for IPs, or why the target is refused (any blocked record,
   * or resolution failure — fail closed).
   */
  async function pinDirectTarget(
    hostname: string,
  ): Promise<{ address: string } | { refused: ProxyRefusal }> {
    const check = await resolveAndCheckHost(hostname.toLowerCase(), {
      resolve: resolveHostFn,
      isBlockedHostFn,
    });
    if (!check.blocked) return { address: check.pinnedAddress };
    return {
      refused: check.reason === "resolution-failed" ? "dns_error" : "destination_ip_prohibited",
    };
  }

  const refuseRequest = (res: ServerResponse, error: ProxyRefusal, body: string) => {
    res.writeHead(403, { "Proxy-Status": proxyStatus(error) });
    res.end(body);
  };
  const refuseTunnel = (clientSocket: Socket, error: ProxyRefusal) => {
    clientSocket.write(connectRefusal(error));
    clientSocket.destroy();
  };

  // One bad request must never become an unhandled rejection: Bun would exit.
  const crashed = (destroy: () => void) => (err: unknown) => {
    logger.error("Forward proxy handler error", {
      error: err instanceof Error ? err.name : "unknown",
    });
    destroy();
  };

  function handleRequest(req: IncomingMessage, res: ServerResponse) {
    // Regular HTTP requests (non-CONNECT) — forward through upstream or direct
    const targetUrl = req.url;
    if (!targetUrl) {
      res.writeHead(400);
      res.end("Missing URL");
      return;
    }

    let parsed: URL;
    try {
      parsed = new URL(targetUrl);
    } catch {
      res.writeHead(400);
      res.end("Invalid URL");
      return;
    }

    // SSRF protection — block requests to internal/private networks.
    const targetPort = parseInt(parsed.port) || (parsed.protocol === "https:" ? 443 : 80);
    if (!isAllowedTarget(parsed.hostname)) {
      refuseRequest(res, "destination_ip_prohibited", "Blocked: internal network");
      return;
    }

    const cleaned = withoutHopByHop(req.headers);
    const dialled = () =>
      emit({ kind: "request-forwarded", target: hostPort(parsed.hostname, targetPort) });

    const forward = (options: RequestOptions, refuseProxyAuth = false) =>
      forwardHttpRequest(
        req,
        res,
        options,
        (err) =>
          logger.error("Forward proxy HTTP error", {
            target: redactUrlForLog(targetUrl),
            error: err.message,
          }),
        { refuseProxyAuth },
      );

    if (upstream) {
      // Chained: the upstream proxy resolves the target remotely — no local
      // DNS to pin. Connect to the proxy itself.
      dialled();
      forward(
        {
          hostname: upstream.host,
          port: upstream.port,
          path: targetUrl,
          method: req.method,
          headers: {
            ...cleaned,
            host: parsed.host,
            ...(upstream.authorization ? { "Proxy-Authorization": upstream.authorization } : {}),
          },
        },
        true,
      );
      return;
    }

    // Direct: resolve-and-pin to close the DNS-rebind gap — the literal
    // isAllowedTarget() check above does not resolve names. The Host header
    // keeps the original name; only the TCP target is pinned.
    void pinDirectTarget(parsed.hostname)
      .then((pinned) => {
        if ("refused" in pinned) {
          refuseRequest(res, pinned.refused, "Blocked: internal network");
          return;
        }
        dialled();
        forward({
          hostname: pinned.address,
          port: targetPort,
          path: parsed.pathname + parsed.search,
          method: req.method,
          headers: { ...cleaned, host: parsed.host },
        });
      })
      .catch(crashed(() => res.destroy()));
  }

  function handleConnect(req: IncomingMessage, clientSocket: Socket, head: Buffer) {
    const target = req.url ?? "";

    // Parse host:port — handles IPv6 bracket notation ([::1]:443)
    const parsedTarget = parseConnectTarget(target);
    if (!parsedTarget) {
      clientSocket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      clientSocket.destroy();
      return;
    }
    const { host, port } = parsedTarget;

    // SSRF protection — block CONNECT tunnels to internal/private networks.
    if (!isAllowedTarget(host)) {
      refuseTunnel(clientSocket, "destination_ip_prohibited");
      return;
    }
    const dialled = () => emit({ kind: "tunnel-opened", target: hostPort(host, port) });

    if (upstream) {
      // Chain through authenticated upstream proxy
      dialled();
      const proxySocket = netConnectWithTimeout(upstream.port, upstream.host, () => {
        let connectReq = `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n`;
        if (upstream.authorization) {
          connectReq += `Proxy-Authorization: ${upstream.authorization}\r\n`;
        }
        connectReq += "\r\n";
        proxySocket.write(connectReq);
      });

      // Accumulate raw Buffers to avoid corrupting binary data after headers
      const chunks: Buffer[] = [];
      let bufferSize = 0;
      let established = false;
      const onData = (chunk: Buffer) => {
        chunks.push(chunk);
        bufferSize += chunk.length;

        // Guard against oversized headers from misbehaving upstream
        if (bufferSize > MAX_CONNECT_HEADER_SIZE) {
          logger.error("CONNECT header too large from upstream", { target, size: bufferSize });
          proxySocket.off("data", onData);
          clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
          clientSocket.destroy();
          proxySocket.destroy();
          return;
        }

        const combined = Buffer.concat(chunks);
        const headerEnd = combined.indexOf("\r\n\r\n");
        if (headerEnd === -1) return;

        // Remove listener BEFORE relay to avoid writing data twice
        proxySocket.off("data", onData);

        const headerStr = combined.subarray(0, headerEnd).toString();
        const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(headerStr)?.[1] ?? 0);
        if (status >= 200 && status < 300) {
          established = true;
          clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          const remaining = combined.subarray(headerEnd + 4);
          if (remaining.length) clientSocket.write(remaining);
          if (head.length) proxySocket.write(head);
          relaySockets(clientSocket, proxySocket);
        } else {
          logger.warn("Upstream CONNECT rejected", { target, status });
          // A 407 asks the sidecar, not the agent, for credentials; no status line or a 1xx-3xx
          // is the proxy failing: both are 502. Another error status is relayed.
          const relayed = status >= 400 && status <= 599 && status !== 407 ? status : 502;
          const reason = relayed === 502 ? "Bad Gateway" : "Upstream Rejected";
          clientSocket.write(`HTTP/1.1 ${relayed} ${reason}\r\n\r\n`);
          clientSocket.destroy();
          proxySocket.destroy();
        }
      };
      proxySocket.on("data", onData);
      proxySocket.setTimeout(upstreamReplyTimeoutMs, () => {
        if (!established) proxySocket.destroy(new Error("upstream proxy did not answer in time"));
      });
      // Half-open allowed: an upstream proxy that hangs up without answering must still fail.
      proxySocket.once("end", () => {
        if (!established) proxySocket.destroy(new Error("upstream proxy closed before answering"));
      });
      proxySocket.on("error", (err) => {
        logger.error("CONNECT upstream error", { target, error: err.message });
        if (!established && !clientSocket.destroyed) {
          clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
        }
        clientSocket.destroy();
      });
      tieSockets(clientSocket, proxySocket);
    } else {
      // Direct connection (pass-through). Resolve-and-pin to close the
      // DNS-rebind gap — the literal isAllowedTarget() check above does not
      // resolve names. Pinning is safe: this is a blind CONNECT tunnel (no
      // TLS termination here), the client's own handshake carries SNI/Host
      // for the original name.
      void pinDirectTarget(host)
        .then((pinned) => {
          if (clientSocket.destroyed) return; // client gave up during resolution
          if ("refused" in pinned) {
            refuseTunnel(clientSocket, pinned.refused);
            return;
          }
          dialled();
          let established = false;
          const targetSocket = netConnectWithTimeout(port, pinned.address, () => {
            established = true;
            clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
            if (head.length) targetSocket.write(head);
            relaySockets(clientSocket, targetSocket);
          });
          targetSocket.on("error", (err) => {
            logger.error("CONNECT direct error", { target, error: err.message });
            // Surface a 502 to the waiting client before tearing down — but only
            // pre-tunnel. Once established, writing into the relayed stream would
            // corrupt it, so just destroy.
            if (!established && !clientSocket.destroyed) {
              clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
            }
            clientSocket.destroy();
          });
          tieSockets(clientSocket, targetSocket);
        })
        .catch(crashed(() => clientSocket.destroy()));
    }
  }

  // Peer gate on BOTH paths, before any upstream work, refused with the same
  // `peer-not-allowed` reason the integration listeners emit.
  const refusePeer = (kind: "request-refused" | "tunnel-refused", target: string, socket: Socket) =>
    emit({ kind, target, reason: "peer-not-allowed", peer: peerAddress(socket) });
  const server = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
    peerAdmitted(req.socket, deps.isPeerAllowed)
      .then((ok) => {
        if (ok) return handleRequest(req, res);
        // The absolute target may carry a secret in its query: origin + path only.
        refusePeer("request-refused", redactUrlForLog(req.url ?? ""), req.socket);
        refuseRequest(res, "http_request_denied", "Blocked: peer not allowed");
      })
      .catch(crashed(() => res.destroy()));
  });
  server.on("connect", (req: IncomingMessage, clientSocket: Socket, head: Buffer) => {
    peerAdmitted(clientSocket, deps.isPeerAllowed)
      .then((ok) => {
        if (ok) return handleConnect(req, clientSocket, head);
        refusePeer("tunnel-refused", req.url ?? "", clientSocket);
        refuseTunnel(clientSocket, "http_request_denied");
      })
      .catch(crashed(() => clientSocket.destroy()));
  });

  server.on("error", (err) => {
    logger.error("Forward proxy server error", { error: err.message });
  });

  const readyPromise = new Promise<void>((resolve, reject) => {
    // A listen failure is a proxy that never comes up: reject, so the caller
    // can stop instead of starting a runner with nothing on its HTTP_PROXY.
    server.once("error", reject);
    server.listen(listenPort, listenHost, () => {
      server.off("error", reject);
      resolve();
    });
  });

  return {
    server,
    ready: readyPromise,
    address: () => {
      const addr = server.address();
      if (addr && typeof addr === "object") {
        return { port: addr.port, host: addr.address };
      }
      return { port: listenPort, host: listenHost };
    },
  };
}
