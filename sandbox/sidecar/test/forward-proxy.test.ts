// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect, afterEach } from "bun:test";
import { createServer } from "node:http";
import type { Server as HttpServer, IncomingMessage, ServerResponse } from "node:http";
import { connect as netConnect, createServer as netCreateServer } from "node:net";
import type { Server as NetServer } from "node:net";
import {
  createForwardProxy,
  type ForwardProxyEvent,
  type ForwardProxyResult,
} from "../forward-proxy.ts";
import { halfCloseClient, startLateReplyServer } from "./helpers/half-close.ts";

// Track servers for cleanup
const servers: (HttpServer | ForwardProxyResult)[] = [];

function cleanup(): Promise<void[]> {
  const promises = servers.map((s) => {
    const srv = "server" in s ? s.server : s;
    return new Promise<void>((resolve) => {
      srv.close(() => resolve());
      // Force-close lingering connections
      setTimeout(() => resolve(), 100);
    });
  });
  servers.length = 0;
  return Promise.all(promises);
}

afterEach(async () => {
  await cleanup();
});

/** Start a simple echo HTTP server on an ephemeral port. Returns port. */
function startEchoServer(): Promise<{ port: number; server: HttpServer }> {
  return new Promise((resolve) => {
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString();
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            method: req.method,
            url: req.url,
            headers: req.headers,
            body,
          }),
        );
      });
    });
    servers.push(server);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" ? addr!.port : 0;
      resolve({ port, server });
    });
  });
}

/**
 * Start a fake upstream HTTP proxy that captures the target hosts it was
 * asked to forward to and replies with a distinguishable response (header
 * `X-Via-Upstream: true`). Use to prove that the forward proxy did — or did
 * not — chain through the upstream for a given target.
 *
 * On CONNECT, replies `403 Forbidden` so the inner forward proxy surfaces
 * an "upstream rejected" status to its caller; if the bypass worked the
 * caller gets `200 Connection Established` directly from the target host.
 */
function startFakeUpstream(): Promise<{
  port: number;
  server: HttpServer;
  receivedHttpHosts: string[];
  receivedConnectTargets: string[];
}> {
  const receivedHttpHosts: string[] = [];
  const receivedConnectTargets: string[] = [];
  return new Promise((resolve) => {
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      let host = "";
      try {
        host = new URL(req.url ?? "").hostname;
      } catch {
        /* ignore */
      }
      receivedHttpHosts.push(host);
      res.writeHead(200, { "Content-Type": "application/json", "X-Via-Upstream": "true" });
      res.end(JSON.stringify({ proxied: true, host }));
    });
    server.on("connect", (req, clientSocket) => {
      receivedConnectTargets.push(req.url ?? "");
      clientSocket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      clientSocket.destroy();
    });
    servers.push(server);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" ? addr!.port : 0;
      resolve({ port, server, receivedHttpHosts, receivedConnectTargets });
    });
  });
}

function makeProxy(
  overrides?: Partial<Parameters<typeof createForwardProxy>[0]>,
): ForwardProxyResult {
  const result = createForwardProxy({
    listenPort: 0,
    listenHost: "127.0.0.1",
    // Allow 127.0.0.1 by default for testing (otherwise echo server is blocked)
    isBlockedHostFn: () => false,
    // The test client is the owning runner; the peer-gate describe overrides this.
    isPeerAllowed: async () => true,
    ...overrides,
  });
  servers.push(result);
  return result;
}

/** Send an HTTP request through the forward proxy. */
async function httpViaProxy(
  proxyPort: number,
  targetUrl: string,
  method = "GET",
): Promise<{ status: number; body: string; headers: Record<string, string> }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(targetUrl);
    const { request } = require("node:http");
    const req = request(
      {
        hostname: "127.0.0.1",
        port: proxyPort,
        path: targetUrl,
        method,
        headers: { host: parsed.host },
      },
      (res: IncomingMessage) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const headers: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) {
            if (typeof v === "string") headers[k] = v;
          }
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString(),
            headers,
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

/** Send a CONNECT request through the forward proxy. Returns the raw status line and head. */
function connectViaProxy(
  proxyPort: number,
  target: string,
): Promise<{ statusCode: number; statusLine: string; head: string }> {
  return new Promise((resolve, reject) => {
    const socket = netConnect(proxyPort, "127.0.0.1", () => {
      socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
    });
    let data = "";
    socket.on("data", (chunk) => {
      data += chunk.toString();
      // Look for end of HTTP response headers
      if (data.includes("\r\n\r\n")) {
        const statusLine = data.split("\r\n")[0]!;
        const statusCode = parseInt(statusLine.split(" ")[1] ?? "0");
        socket.destroy();
        resolve({ statusCode, statusLine, head: data.split("\r\n\r\n")[0]! });
      }
    });
    socket.on("error", reject);
    // Timeout in case nothing comes back
    setTimeout(() => {
      socket.destroy();
      reject(new Error("CONNECT timeout"));
    }, 5000);
  });
}

// --- Listen failure ---

describe("listen failure", () => {
  it("rejects ready when the port is taken", async () => {
    const holder = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    try {
      const proxy = makeProxy({ listenPort: holder.port });
      await expect(proxy.ready).rejects.toMatchObject({ code: "EADDRINUSE" });
    } finally {
      holder.stop(true);
    }
  });
});

// --- HTTP forwarding ---

describe("HTTP forwarding", () => {
  it("forwards GET to echo server", async () => {
    const echo = await startEchoServer();
    const proxy = makeProxy();
    await proxy.ready;
    const { port } = proxy.address();

    const res = await httpViaProxy(port, `http://127.0.0.1:${echo.port}/test?q=1`);
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.method).toBe("GET");
    expect(body.url).toBe("/test?q=1");
  });

  it("blocks 127.0.0.1 with real isBlockedHost", async () => {
    const proxy = makeProxy({ isBlockedHostFn: undefined });
    await proxy.ready;
    const { port } = proxy.address();

    const res = await httpViaProxy(port, "http://127.0.0.1:9999/blocked");
    expect(res.status).toBe(403);
    expect(res.body).toContain("Blocked");
    expect(res.headers["proxy-status"]).toBe("appstrate-sidecar; error=destination_ip_prohibited");
  });

  it("blocks 169.254.x.x with real isBlockedHost", async () => {
    const proxy = makeProxy({ isBlockedHostFn: undefined });
    await proxy.ready;
    const { port } = proxy.address();

    const res = await httpViaProxy(port, "http://169.254.169.254/latest/meta-data/");
    expect(res.status).toBe(403);
  });

  it("returns 400 for invalid URL", async () => {
    const proxy = makeProxy();
    await proxy.ready;
    const { port } = proxy.address();

    // Use raw TCP to send an HTTP request with an invalid URL
    // (Bun's http.request validates URLs before sending)
    const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const socket = netConnect(port, "127.0.0.1", () => {
        socket.write("GET not-a-valid-url HTTP/1.1\r\nHost: invalid\r\n\r\n");
      });
      let data = "";
      socket.on("data", (chunk) => {
        data += chunk.toString();
      });
      socket.on("end", () => {
        const statusLine = data.split("\r\n")[0] ?? "";
        const statusCode = parseInt(statusLine.split(" ")[1] ?? "0");
        const bodyStart = data.indexOf("\r\n\r\n");
        const body = bodyStart >= 0 ? data.slice(bodyStart + 4) : "";
        resolve({ status: statusCode, body });
      });
      socket.on("error", reject);
      setTimeout(() => {
        socket.destroy();
        reject(new Error("timeout"));
      }, 5000);
    });
    expect(res.status).toBe(400);
  });

  it("strips hop-by-hop headers", async () => {
    const echo = await startEchoServer();
    const proxy = makeProxy();
    await proxy.ready;
    const { port } = proxy.address();

    // Send a request with a hop-by-hop header
    const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const { request } = require("node:http");
      const req = request(
        {
          hostname: "127.0.0.1",
          port,
          path: `http://127.0.0.1:${echo.port}/headers`,
          method: "GET",
          headers: {
            host: `127.0.0.1:${echo.port}`,
            "proxy-authorization": "Basic secret",
            "x-custom": "keep-me",
          },
        },
        (res: IncomingMessage) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () =>
            resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }),
          );
        },
      );
      req.on("error", reject);
      req.end();
    });

    const body = JSON.parse(res.body);
    expect(body.headers["proxy-authorization"]).toBeUndefined();
    expect(body.headers["x-custom"]).toBe("keep-me");
  });

  it("returns 502 on upstream connection error", async () => {
    const proxy = makeProxy();
    await proxy.ready;
    const { port } = proxy.address();

    // Target a port that's not listening
    const res = await httpViaProxy(port, "http://127.0.0.1:1/nothing");
    expect(res.status).toBe(502);
  });
});

// --- Peer gate (#1458) ---

describe("peer gate", () => {
  /** A proxy that refuses every peer, in front of an echo server counting its connections. */
  async function refusingProxy() {
    const echo = await startEchoServer();
    let upstreamConnections = 0;
    echo.server.on("connection", () => upstreamConnections++);
    const peers: string[] = [];
    const events: ForwardProxyEvent[] = [];
    const proxy = makeProxy({
      isPeerAllowed: async ({ address }) => {
        peers.push(address);
        return false;
      },
      onEvent: (event) => events.push(event),
    });
    await proxy.ready;
    return {
      echo,
      port: proxy.address().port,
      peers,
      events,
      upstream: () => upstreamConnections,
    };
  }

  it("refuses a plain HTTP request from a runner peer before any upstream work", async () => {
    const { echo, port, peers, events, upstream } = await refusingProxy();
    const res = await httpViaProxy(port, `http://127.0.0.1:${echo.port}/x?token=secret`);
    expect(res.status).toBe(403);
    expect(res.headers["proxy-status"]).toBe("appstrate-sidecar; error=http_request_denied");
    expect(peers).toEqual(["127.0.0.1"]);
    expect(upstream()).toBe(0);
    // The query never reaches the log: it may carry a secret.
    expect(events).toEqual([
      {
        kind: "request-refused",
        target: `http://127.0.0.1:${echo.port}/x`,
        reason: "peer-not-allowed",
        peer: "127.0.0.1",
      },
    ]);
  });

  it("refuses a CONNECT from a runner peer before any upstream work", async () => {
    const { echo, port, peers, events, upstream } = await refusingProxy();
    const res = await connectViaProxy(port, `127.0.0.1:${echo.port}`);
    expect(res.statusCode).toBe(403);
    expect(res.head).toContain("\r\nProxy-Status: appstrate-sidecar; error=http_request_denied");
    expect(peers).toEqual(["127.0.0.1"]);
    expect(upstream()).toBe(0);
    expect(events).toEqual([
      {
        kind: "tunnel-refused",
        target: `127.0.0.1:${echo.port}`,
        reason: "peer-not-allowed",
        peer: "127.0.0.1",
      },
    ]);
  });
});

// --- CONNECT tunneling ---

describe("CONNECT tunneling", () => {
  it("establishes tunnel to allowed host", async () => {
    const echo = await startEchoServer();
    const proxy = makeProxy();
    await proxy.ready;
    const { port } = proxy.address();

    const res = await connectViaProxy(port, `127.0.0.1:${echo.port}`);
    expect(res.statusCode).toBe(200);
    expect(res.statusLine).toContain("Connection Established");
  });

  it("blocks loopback with real isBlockedHost", async () => {
    const proxy = makeProxy({ isBlockedHostFn: undefined });
    await proxy.ready;
    const { port } = proxy.address();

    const res = await connectViaProxy(port, "127.0.0.1:443");
    expect(res.statusCode).toBe(403);
  });

  it("blocks metadata service with real isBlockedHost", async () => {
    const proxy = makeProxy({ isBlockedHostFn: undefined });
    await proxy.ready;
    const { port } = proxy.address();

    const res = await connectViaProxy(port, "169.254.169.254:80");
    expect(res.statusCode).toBe(403);
  });

  it("returns 400 for empty host", async () => {
    const proxy = makeProxy();
    await proxy.ready;
    const { port } = proxy.address();

    const res = await connectViaProxy(port, ":443");
    expect(res.statusCode).toBe(400);
  });

  it("returns 400 for malformed bracket notation", async () => {
    const proxy = makeProxy();
    await proxy.ready;
    const { port } = proxy.address();

    const res = await connectViaProxy(port, "[::1:443");
    expect(res.statusCode).toBe(400);
  });

  it("blocks IPv6 loopback with real isBlockedHost", async () => {
    const proxy = makeProxy({ isBlockedHostFn: undefined });
    await proxy.ready;
    const { port } = proxy.address();

    const res = await connectViaProxy(port, "[::1]:443");
    expect(res.statusCode).toBe(403);
  });
});

// --- DNS rebind guard (resolve-and-pin on the direct paths) ---

describe("DNS rebind guard", () => {
  it("CONNECT: refuses a DNS name that RESOLVES to a blocked address (real isBlockedHost)", async () => {
    // `rebind.example` passes the literal blocklist, but its A record points
    // inside — the resolve-and-pin layer must refuse before any tunnel opens.
    const proxy = makeProxy({
      isBlockedHostFn: undefined,
      resolveHostFn: async () => ["169.254.169.254"],
    });
    await proxy.ready;
    const { port } = proxy.address();

    const res = await connectViaProxy(port, "rebind.example:443");
    expect(res.statusCode).toBe(403);
    expect(res.head).toContain("Proxy-Status: appstrate-sidecar; error=destination_ip_prohibited");
  });

  it("CONNECT: refuses (fails closed) when DNS resolution fails", async () => {
    const proxy = makeProxy({
      isBlockedHostFn: undefined,
      resolveHostFn: async () => {
        throw new Error("NXDOMAIN");
      },
    });
    await proxy.ready;
    const { port } = proxy.address();

    const res = await connectViaProxy(port, "nxdomain.example:443");
    expect(res.statusCode).toBe(403);
    expect(res.head).toContain("Proxy-Status: appstrate-sidecar; error=dns_error");
  });

  it("CONNECT: tunnels to the PINNED resolved IP for an allowed DNS name", async () => {
    const echo = await startEchoServer();
    // `pinned.example` does NOT resolve in real DNS — the tunnel can only
    // open if the proxy connects to the injected resolver's answer (the pin).
    const proxy = makeProxy({ resolveHostFn: async () => ["127.0.0.1"] });
    await proxy.ready;
    const { port } = proxy.address();

    const res = await connectViaProxy(port, `pinned.example:${echo.port}`);
    expect(res.statusCode).toBe(200);
    expect(res.statusLine).toContain("Connection Established");
  });

  it("HTTP: refuses a DNS name that RESOLVES to a blocked address (real isBlockedHost)", async () => {
    const proxy = makeProxy({
      isBlockedHostFn: undefined,
      resolveHostFn: async () => ["10.0.0.5"],
    });
    await proxy.ready;
    const { port } = proxy.address();

    const res = await httpViaProxy(port, "http://rebind.example/latest/meta-data/");
    expect(res.status).toBe(403);
    expect(res.headers["proxy-status"]).toBe("appstrate-sidecar; error=destination_ip_prohibited");
  });

  it("HTTP: forwards to the PINNED resolved IP, preserving the original Host header", async () => {
    const echo = await startEchoServer();
    const proxy = makeProxy({ resolveHostFn: async () => ["127.0.0.1"] });
    await proxy.ready;
    const { port } = proxy.address();

    const res = await httpViaProxy(port, `http://pinned.example:${echo.port}/via-pin`);
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.url).toBe("/via-pin");
    // The TCP target was pinned but the Host header kept the original name.
    expect(body.headers.host).toBe(`pinned.example:${echo.port}`);
  });
});

// --- Upstream proxy chaining ---

describe("upstream proxy chaining", () => {
  it("HTTP: a request is routed through the upstream proxy", async () => {
    const target = await startEchoServer();
    const upstream = await startFakeUpstream();
    const proxy = makeProxy({
      proxyUrl: `http://127.0.0.1:${upstream.port}`,
      isBlockedHostFn: () => false,
    });
    await proxy.ready;
    const { port } = proxy.address();

    const res = await httpViaProxy(port, `http://127.0.0.1:${target.port}/external`);
    expect(res.status).toBe(200);
    expect(res.headers["x-via-upstream"]).toBe("true");
    expect(upstream.receivedHttpHosts).toContain("127.0.0.1");
  });

  it("CONNECT: a tunnel is chained through the upstream proxy", async () => {
    const echo = await startEchoServer();
    const upstream = await startFakeUpstream();
    const proxy = makeProxy({
      proxyUrl: `http://127.0.0.1:${upstream.port}`,
      isBlockedHostFn: () => false,
    });
    await proxy.ready;
    const { port } = proxy.address();

    const res = await connectViaProxy(port, `127.0.0.1:${echo.port}`);
    // Fake upstream rejects CONNECT with 403 → forward proxy surfaces "Upstream Rejected".
    expect(res.statusCode).toBe(403);
    expect(upstream.receivedConnectTargets).toContain(`127.0.0.1:${echo.port}`);
  });

  // The chained legs resolve nothing locally: the literal check is all that stands between the
  // runner and an internal target, and the upstream proxy must never be asked for one.
  it("HTTP: refuses an internal target before asking the upstream proxy", async () => {
    const upstream = await startFakeUpstream();
    const proxy = makeProxy({
      proxyUrl: `http://127.0.0.1:${upstream.port}`,
      isBlockedHostFn: undefined,
    });
    await proxy.ready;
    const res = await httpViaProxy(
      proxy.address().port,
      "http://169.254.169.254/latest/meta-data/",
    );
    expect(res.status).toBe(403);
    expect(upstream.receivedHttpHosts).toEqual([]);
  });

  it("CONNECT: refuses an internal target before asking the upstream proxy", async () => {
    const upstream = await startFakeUpstream();
    const proxy = makeProxy({
      proxyUrl: `http://127.0.0.1:${upstream.port}`,
      isBlockedHostFn: undefined,
    });
    await proxy.ready;
    const res = await connectViaProxy(proxy.address().port, "10.0.0.1:443");
    expect(res.statusCode).toBe(403);
    expect(upstream.receivedConnectTargets).toEqual([]);
  });
});

describe("CONNECT tunnels half-close", () => {
  it("relays the client's FIN as a FIN: the upstream's later answer arrives, then both close", async () => {
    const tracked: NetServer[] = [];
    const upstream = await startLateReplyServer((server) => tracked.push(server));
    const proxy = makeProxy();
    await proxy.ready;

    const res = await halfCloseClient(proxy.address().port, "ping", `127.0.0.1:${upstream.port}`);
    expect(res).toEqual({ received: "late:ping", closed: true });
    await upstream.closed;
    for (const server of tracked) server.close();
  });

  it("answers 502 when the upstream proxy hangs up without answering the CONNECT", async () => {
    // Half-open upstream sockets must not leave the client waiting on a proxy that only sent a FIN.
    const hangUp = netCreateServer({ allowHalfOpen: true }, (socket) => {
      socket.once("data", () => socket.end());
      socket.on("error", () => {});
    });
    await new Promise<void>((res) => hangUp.listen(0, "127.0.0.1", () => res()));
    const proxy = makeProxy({
      proxyUrl: `http://127.0.0.1:${(hangUp.address() as { port: number }).port}`,
    });
    await proxy.ready;

    const res = await connectViaProxy(proxy.address().port, "example.com:443");
    expect(res.statusCode).toBe(502);
    hangUp.close();
  });
});

// --- Lifecycle ---

describe("lifecycle", () => {
  it("ready promise resolves", async () => {
    const proxy = makeProxy();
    await proxy.ready;
  });

  it("address returns ephemeral port", async () => {
    const proxy = makeProxy();
    await proxy.ready;
    const addr = proxy.address();
    expect(addr.port).toBeGreaterThan(0);
    expect(addr.host).toBe("127.0.0.1");
  });

  it("server.close stops listening", async () => {
    const proxy = makeProxy();
    await proxy.ready;
    const { port } = proxy.address();
    expect(port).toBeGreaterThan(0);
    await new Promise<void>((resolve) => proxy.server.close(() => resolve()));
    // Remove from cleanup list since we closed manually
    const idx = servers.indexOf(proxy);
    if (idx !== -1) servers.splice(idx, 1);
  });
});

// --- What the sandbox reaches: each destination dialled, host:port only ---

describe("destination inventory", () => {
  it("reports each request and tunnel it dials, by host:port, never a path or a query", async () => {
    const echo = await startEchoServer();
    const events: ForwardProxyEvent[] = [];
    const proxy = makeProxy({ onEvent: (event) => events.push(event) });
    await proxy.ready;
    const { port } = proxy.address();

    const res = await httpViaProxy(port, `http://127.0.0.1:${echo.port}/p?token=secret`);
    expect(res.status).toBe(200);
    expect((await connectViaProxy(port, `127.0.0.1:${echo.port}`)).statusCode).toBe(200);
    expect(events).toEqual([
      { kind: "request-forwarded", target: `127.0.0.1:${echo.port}` },
      { kind: "tunnel-opened", target: `127.0.0.1:${echo.port}` },
    ]);
  });

  it("reports the port its scheme defaults to, chained or direct", async () => {
    const upstream = await startFakeUpstream();
    const events: ForwardProxyEvent[] = [];
    const proxy = makeProxy({
      proxyUrl: `http://127.0.0.1:${upstream.port}`,
      onEvent: (event) => events.push(event),
    });
    await proxy.ready;
    const { port } = proxy.address();

    await httpViaProxy(port, "https://example.test/x");
    await httpViaProxy(port, "http://example.test/y");
    await connectViaProxy(port, "[2001:db8::1]:8443");
    expect(events).toEqual([
      { kind: "request-forwarded", target: "example.test:443" },
      { kind: "request-forwarded", target: "example.test:80" },
      { kind: "tunnel-opened", target: "[2001:db8::1]:8443" },
    ]);
  });

  it("reports nothing it refused to dial", async () => {
    const events: ForwardProxyEvent[] = [];
    const proxy = makeProxy({ isBlockedHostFn: undefined, onEvent: (e) => events.push(e) });
    await proxy.ready;
    const { port } = proxy.address();

    expect((await httpViaProxy(port, "http://10.0.0.1/")).status).toBe(403);
    expect((await connectViaProxy(port, "10.0.0.1:443")).statusCode).toBe(403);
    expect(events).toEqual([]);
  });
});
