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
  forwardHttpRequest,
  parseConnectTarget,
  netConnectWithTimeout,
  relaySockets,
  tieSockets,
  withoutHopByHop,
} from "./connect-tunnel.ts";
import { logger } from "./logger.ts";
import { redactUrlForLog } from "./redact.ts";

/**
 * One runner's forward proxy: its own listener, admitting that runner alone. Open (a spec
 * declaring `network: "proxy"`): any public destination, every internal address refused (the
 * platform API included), chained through the run's upstream proxy when one is set. Closed
 * (`network: "closed"`): every destination refused with an explicit policy refusal, so a
 * proxy-aware client reports the policy instead of a connection error.
 */
interface ForwardProxyDeps {
  /** The runner it serves, named in every event it logs. */
  integrationId: string;
  /** The platform withheld Internet access: nothing is resolved or dialled, ever. */
  closed?: boolean;
  /** The run's upstream egress proxy; absent = direct egress. */
  proxyUrl?: string;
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

/** The header naming a policy refusal, apart from an SSRF block or an upstream failure. */
export const REFUSAL_HEADER = "X-Appstrate-Refusal";
const EGRESS_POLICY_REFUSAL =
  "Blocked by the sandbox network policy: this run has no Internet access. " +
  "Reach external services through the agent's integrations.\n";

/** `host:port` of a destination, the only part of it an event logs (never a path or a query). */
function hostPort(host: string, port: number): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]:${port}` : `${host}:${port}`;
}

/** `host:port` of an absolute-form request target, the port defaulted from its scheme. */
function urlTarget(url: URL): string {
  return hostPort(url.hostname, parseInt(url.port) || (url.protocol === "https:" ? 443 : 80));
}

export interface ForwardProxyResult {
  server: HttpServer;
  ready: Promise<void>; // resolves when the port is bound, rejects if it cannot be (EADDRINUSE)
  address: () => { port: number; host: string };
}

/** The upstream egress proxy to chain through, or `null` for direct egress. */
function parseUpstreamProxy(
  proxyUrl: string | undefined,
): { host: string; port: number; auth: string | null } | null {
  if (!proxyUrl) return null;
  try {
    const url = new URL(proxyUrl);
    // HTTPS upstream proxies are not supported — the forward proxy connects via plain TCP.
    if (url.protocol === "https:") {
      logger.warn(
        "HTTPS upstream proxy not supported, connection will use plain TCP — proxy may reject",
        { proxyUrl: url.origin },
      );
    }
    return {
      host: url.hostname,
      port: parseInt(url.port) || (url.protocol === "https:" ? 443 : 80),
      auth: url.username
        ? "Basic " + btoa(decodeURIComponent(url.username) + ":" + decodeURIComponent(url.password))
        : null,
    };
  } catch {
    // The value is not logged: a proxy URL can carry `user:pass`.
    logger.warn("Invalid proxy URL, ignoring");
    return null;
  }
}

export function createForwardProxy(deps: ForwardProxyDeps): ForwardProxyResult {
  const { listenPort, listenHost } = deps;
  const isBlockedHostFn = deps.isBlockedHostFn ?? isBlockedHost;
  const resolveHostFn = deps.resolveHostFn;

  const MAX_CONNECT_HEADER_SIZE = 16_384; // 16 KB — CONNECT response headers should be tiny

  const upstream = parseUpstreamProxy(deps.proxyUrl);

  // Allowed traffic is logged too: the inventory of what a sandbox reaches, before an operator
  // closes it. A destination is `host:port`, never more.
  const event = (level: "info" | "warn", fields: Record<string, unknown>) =>
    logger[level]("forward proxy event", { ...fields, integrationId: deps.integrationId });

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
   * literal itself for IPs, or `null` when the target must be refused (any
   * blocked record, or resolution failure — fail closed).
   */
  async function pinDirectTarget(hostname: string): Promise<string | null> {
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

    // SSRF protection — block requests to internal/private networks.
    const targetPort = parseInt(parsed.port) || 80;
    if (!isAllowedTarget(parsed.hostname)) {
      res.writeHead(403);
      res.end("Blocked: internal network");
      return;
    }

    const cleaned = withoutHopByHop(req.headers);
    const forwarded = () => event("info", { kind: "request-forwarded", target: urlTarget(parsed) });

    const forward = (options: RequestOptions) =>
      forwardHttpRequest(req, res, options, (err) =>
        logger.error("Forward proxy HTTP error", {
          target: redactUrlForLog(targetUrl),
          error: err.message,
        }),
      );

    if (upstream) {
      // Chained: the upstream proxy resolves the target remotely — no local
      // DNS to pin. Connect to the proxy itself.
      forwarded();
      forward({
        hostname: upstream.host,
        port: upstream.port,
        path: targetUrl,
        method: req.method,
        headers: {
          ...cleaned,
          host: parsed.host,
          ...(upstream.auth ? { "Proxy-Authorization": upstream.auth } : {}),
        },
      });
      return;
    }

    // Direct: resolve-and-pin to close the DNS-rebind gap — the literal
    // isAllowedTarget() check above does not resolve names. The Host header
    // keeps the original name; only the TCP target is pinned.
    void pinDirectTarget(parsed.hostname)
      .then((pinned) => {
        if (pinned === null) {
          res.writeHead(403);
          res.end("Blocked: internal network");
          return;
        }
        forwarded();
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

    // SSRF protection — block CONNECT tunnels to internal/private networks.
    if (!isAllowedTarget(host)) {
      clientSocket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      clientSocket.destroy();
      return;
    }

    if (upstream) {
      // Chain through authenticated upstream proxy
      const proxySocket = netConnectWithTimeout(upstream.port, upstream.host, () => {
        let connectReq = `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n`;
        if (upstream.auth) connectReq += `Proxy-Authorization: ${upstream.auth}\r\n`;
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
        const status = parseInt(headerStr.split(" ")[1] ?? "0");
        if (status === 200) {
          established = true;
          event("info", { kind: "tunnel-opened", target: hostPort(host, port) });
          clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          const remaining = combined.subarray(headerEnd + 4);
          if (remaining.length) clientSocket.write(remaining);
          if (head.length) proxySocket.write(head);
          relaySockets(clientSocket, proxySocket);
        } else {
          logger.warn("Upstream CONNECT rejected", { target, status });
          clientSocket.write(`HTTP/1.1 ${status} Upstream Rejected\r\n\r\n`);
          clientSocket.destroy();
          proxySocket.destroy();
        }
      };
      proxySocket.on("data", onData);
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
          if (pinned === null) {
            clientSocket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
            clientSocket.destroy();
            return;
          }
          let established = false;
          const targetSocket = netConnectWithTimeout(port, pinned, () => {
            established = true;
            event("info", { kind: "tunnel-opened", target: hostPort(host, port) });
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

  /** Closed: a parseable request is refused by policy, never resolved nor dialled. */
  function refuseRequest(req: IncomingMessage, res: ServerResponse) {
    let parsed: URL;
    try {
      parsed = new URL(req.url ?? "");
    } catch {
      res.writeHead(400);
      res.end("Invalid URL");
      return;
    }
    event("warn", { kind: "request-refused", target: urlTarget(parsed), reason: "egress-policy" });
    res.writeHead(403, {
      [REFUSAL_HEADER]: "egress_policy",
      "Content-Type": "text/plain; charset=utf-8",
    });
    res.end(EGRESS_POLICY_REFUSAL);
  }

  function refuseTunnel(req: IncomingMessage, clientSocket: Socket) {
    clientSocket.on("error", () => clientSocket.destroy());
    const parsedTarget = parseConnectTarget(req.url ?? "");
    if (!parsedTarget) {
      clientSocket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      clientSocket.destroy();
      return;
    }
    event("warn", {
      kind: "tunnel-refused",
      target: hostPort(parsedTarget.host, parsedTarget.port),
      reason: "egress-policy",
    });
    clientSocket.end(
      "HTTP/1.1 403 Forbidden\r\n" +
        `${REFUSAL_HEADER}: egress_policy\r\n` +
        "Content-Type: text/plain; charset=utf-8\r\n" +
        `Content-Length: ${Buffer.byteLength(EGRESS_POLICY_REFUSAL)}\r\n` +
        "Connection: close\r\n\r\n" +
        EGRESS_POLICY_REFUSAL,
    );
    // A client that never closes its half must not hold the socket.
    clientSocket.setTimeout(5_000, () => clientSocket.destroy());
  }

  const onRequest = deps.closed ? refuseRequest : handleRequest;
  const onConnect = deps.closed ? refuseTunnel : handleConnect;

  // Peer gate on BOTH paths and in both modes, before any other work. A refusal
  // is logged with the same `peer-not-allowed` reason the integration listeners
  // emit, so a peer reaching for another runner's proxy shows up in the log.
  const refusePeer = (kind: "request-refused" | "tunnel-refused", target: string, socket: Socket) =>
    event("warn", { kind, target, reason: "peer-not-allowed", peer: peerAddress(socket) });
  const server = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
    peerAdmitted(req.socket, deps.isPeerAllowed)
      .then((ok) => {
        if (ok) return onRequest(req, res);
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
        if (ok) return onConnect(req, clientSocket, head);
        refusePeer("tunnel-refused", req.url ?? "", clientSocket);
        clientSocket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        clientSocket.destroy();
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
