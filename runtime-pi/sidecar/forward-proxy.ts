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
  type SidecarConfig,
} from "./helpers.ts";
import {
  forwardHttpRequest,
  parseConnectTarget,
  netConnectWithTimeout,
  relaySockets,
  tieSockets,
  withoutHopByHop,
} from "./connect-tunnel.ts";
import { logger } from "./logger.ts";
import { redactUrlForLog } from "./redact.ts";
import type { UpstreamProxy } from "@appstrate/afps-shared/upstream-proxy";

/** How long an upstream proxy may take to answer a CONNECT once its socket is open. */
const UPSTREAM_CONNECT_REPLY_TIMEOUT_MS = 30_000;

interface ForwardProxyDeps {
  config: SidecarConfig;
  /** The instance's `PROXY_URL`: every target but the platform endpoint, no direct fallback. */
  upstreamProxy: UpstreamProxy | null;
  upstreamReplyTimeoutMs?: number;
  listenPort?: number; // default 8081 — tests use 0 (ephemeral)
  listenHost?: string; // default "0.0.0.0" — tests use "127.0.0.1"
  isBlockedHostFn?: typeof isBlockedHost; // injectable for testing pass-through
  /**
   * Injectable DNS resolver for the rebind guard (tests stub it; production
   * uses the system resolver). Only consulted for non-IP-literal targets on
   * the DIRECT paths — upstream-proxy-chained traffic resolves remotely and
   * the trusted platform host keeps its name-based connect.
   */
  resolveHostFn?: HostResolver;
  /** Keeps integration runners from bypassing their own egress allowlist here. */
  isPeerAllowed: PeerCheck;
}

export interface ForwardProxyResult {
  server: HttpServer;
  ready: Promise<void>; // resolves when the port is bound, rejects if it cannot be (EADDRINUSE)
  readySync: boolean; // synchronous check
  address: () => { port: number; host: string };
}

export function createForwardProxy(deps: ForwardProxyDeps): ForwardProxyResult {
  const { config } = deps;
  const listenPort = deps.listenPort ?? 8081;
  const listenHost = deps.listenHost ?? "0.0.0.0";
  const isBlockedHostFn = deps.isBlockedHostFn ?? isBlockedHost;
  const resolveHostFn = deps.resolveHostFn;
  const upstreamReplyTimeoutMs = deps.upstreamReplyTimeoutMs ?? UPSTREAM_CONNECT_REPLY_TIMEOUT_MS;

  const MAX_CONNECT_HEADER_SIZE = 16_384; // 16 KB — CONNECT response headers should be tiny

  // Platform traffic bypasses the upstream proxy: it is internal and HMAC-scoped
  // to one run, and egress proxies (Decodo, Bright Data, …) typically refuse
  // RFC1918 / docker-bridge hosts with a 403, which would fail the agent's very
  // first sink POST (`emitRuntimeReady`).
  function upstreamFor(targetHost: string, targetPort: number): UpstreamProxy | null {
    return isPlatformEndpoint(targetHost, targetPort) ? null : deps.upstreamProxy;
  }

  // The platform API is a trusted destination: the agent can only send
  // HMAC-signed messages there (the run secret is scoped to a single run).
  // In local dev the platform URL resolves to `host.docker.internal`, which
  // is in the SSRF blocklist — exempt that exact endpoint (host AND port) so
  // sink/finalize traffic can reach the platform. Any other port on the same
  // host, like every other internal host, stays under the egress policy.
  const platform = URL.parse(config.platformApiUrl);
  const platformPort = Number(platform?.port) || (platform?.protocol === "https:" ? 443 : 80);
  function isPlatformEndpoint(hostname: string, port: number): boolean {
    return hostname.toLowerCase() === platform?.hostname.toLowerCase() && port === platformPort;
  }

  function isAllowedTarget(hostname: string, port: number): boolean {
    // The platform endpoint is always reachable (HMAC-scoped internal traffic).
    if (isPlatformEndpoint(hostname, port)) return true;
    // Always-on SSRF blocklist (private ranges, link-local, metadata, …).
    return !isBlockedHostFn(hostname.toLowerCase());
  }

  /**
   * DNS-rebind guard for the DIRECT egress paths (resolve-and-pin): a DNS
   * name whose A/AAAA record points inside (10.x, 169.254.169.254, …) passes
   * the literal `isAllowedTarget` check but must NOT reach the boundary.
   * Returns the address to connect to — the PINNED resolved IP for DNS names
   * (so the actual connect can't re-resolve to a different answer), the
   * literal itself for IPs, or `null` when the target must be refused (any
   * blocked record, or resolution failure — fail closed).
   *
   * The trusted platform endpoint is exempt and keeps its name-based connect:
   * in local dev it is `host.docker.internal`/an internal name by design, and
   * platform traffic is HMAC-scoped (same rationale as `isAllowedTarget`).
   */
  async function pinDirectTarget(hostname: string, port: number): Promise<string | null> {
    if (isPlatformEndpoint(hostname, port)) return hostname;
    const check = await resolveAndCheckHost(hostname.toLowerCase(), {
      resolve: resolveHostFn,
      isBlockedHostFn,
    });
    return check.blocked ? null : check.pinnedAddress;
  }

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

    // SSRF protection — block requests to internal/private networks,
    // except the trusted platform API (handles local-dev host.docker.internal).
    const targetPort = parseInt(parsed.port) || 80;
    if (!isAllowedTarget(parsed.hostname, targetPort)) {
      res.writeHead(403);
      res.end("Blocked: internal network");
      return;
    }

    const upstream = upstreamFor(parsed.hostname, targetPort);

    const cleaned = withoutHopByHop(req.headers);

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
    void pinDirectTarget(parsed.hostname, targetPort)
      .then((pinned) => {
        if (pinned === null) {
          res.writeHead(403);
          res.end("Blocked: internal network");
          return;
        }
        forward({
          hostname: pinned,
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

    // SSRF protection — block CONNECT tunnels to internal/private networks,
    // except the trusted platform API (handles local-dev host.docker.internal).
    if (!isAllowedTarget(host, port)) {
      clientSocket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      clientSocket.destroy();
      return;
    }

    const upstream = upstreamFor(host, port);

    if (upstream) {
      // Chain through authenticated upstream proxy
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
        if (status === 200) {
          established = true;
          clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          const remaining = combined.subarray(headerEnd + 4);
          if (remaining.length) clientSocket.write(remaining);
          if (head.length) proxySocket.write(head);
          relaySockets(clientSocket, proxySocket);
        } else {
          logger.warn("Upstream CONNECT rejected", { target, status });
          // Another error status is relayed. A 407 asks the sidecar, not the agent, for
          // credentials (RFC 9110 §15.5.8), and no status line or a 1xx-3xx is the proxy
          // failing: both are 502.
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
      // for the original name. The platform endpoint keeps a name-based connect.
      void pinDirectTarget(host, port)
        .then((pinned) => {
          if (clientSocket.destroyed) return; // client gave up during resolution
          if (pinned === null) {
            clientSocket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
            clientSocket.destroy();
            return;
          }
          let established = false;
          const targetSocket = netConnectWithTimeout(port, pinned, () => {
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

  // Peer gate on BOTH paths, before any upstream work. A refusal is logged
  // with the same `peer-not-allowed` reason the integration listeners emit, so
  // a runner reaching for the agent's proxy shows up in the sidecar log.
  const refusePeer = (kind: "request-refused" | "tunnel-refused", target: string, socket: Socket) =>
    logger.warn("forward proxy event", {
      kind,
      target,
      reason: "peer-not-allowed",
      peer: peerAddress(socket),
    });
  const server = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
    peerAdmitted(req.socket, deps.isPeerAllowed)
      .then((ok) => {
        if (ok) return handleRequest(req, res);
        // The absolute target may carry a secret in its query: origin + path only.
        refusePeer("request-refused", redactUrlForLog(req.url ?? ""), req.socket);
        res.writeHead(403);
        res.end("Blocked: peer not allowed");
      })
      .catch(crashed(() => res.destroy()));
  });
  server.on("connect", (req: IncomingMessage, clientSocket: Socket, head: Buffer) => {
    peerAdmitted(clientSocket, deps.isPeerAllowed)
      .then((ok) => {
        if (ok) return handleConnect(req, clientSocket, head);
        refusePeer("tunnel-refused", req.url ?? "", clientSocket);
        clientSocket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        clientSocket.destroy();
      })
      .catch(crashed(() => clientSocket.destroy()));
  });

  server.on("error", (err) => {
    logger.error("Forward proxy server error", { error: err.message });
  });

  let readySyncFlag = false;
  const readyPromise = new Promise<void>((resolve, reject) => {
    // A listen failure is a proxy that never comes up: reject, so the caller
    // can stop instead of serving the agent with nothing on its HTTP_PROXY.
    server.once("error", reject);
    server.listen(listenPort, listenHost, () => {
      server.off("error", reject);
      readySyncFlag = true;
      resolve();
    });
  });

  return {
    server,
    ready: readyPromise,
    get readySync() {
      return readySyncFlag;
    },
    address: () => {
      const addr = server.address();
      if (addr && typeof addr === "object") {
        return { port: addr.port, host: addr.address };
      }
      return { port: listenPort, host: listenHost };
    },
  };
}
