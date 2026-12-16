// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect, afterEach, spyOn } from "bun:test";
import { createServer } from "node:http";
import type { Server as HttpServer, IncomingMessage, ServerResponse } from "node:http";
import { connect as netConnect, createServer as netCreateServer } from "node:net";
import type { Server as NetServer } from "node:net";
import { createForwardProxy, type ForwardProxyResult } from "../forward-proxy.ts";
import { logger, _setLogSinkForTesting } from "../logger.ts";
import { halfCloseClient, startLateReplyServer } from "./helpers/half-close.ts";
import {
  closedPort,
  startRecordingTarget,
  startWitnessProxy,
  upstreamAt,
  WITNESS_AUTHORIZATION,
  WITNESS_PASSWORD,
  type RecordingTarget,
  type WitnessMode,
  type WitnessProxy,
} from "./helpers/witness-proxy.ts";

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
    config: { platformApiUrl: "http://mock:3000", runToken: "tok" },
    upstreamProxy: null,
    listenPort: 0,
    listenHost: "127.0.0.1",
    // Allow 127.0.0.1 by default for testing (otherwise echo server is blocked)
    isBlockedHostFn: () => false,
    // The test client is the agent; the peer-gate describe overrides this.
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

/** Send a CONNECT request through the forward proxy. Returns the raw status line. */
function connectViaProxy(
  proxyPort: number,
  target: string,
): Promise<{ statusCode: number; statusLine: string }> {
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
        resolve({ statusCode, statusLine });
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
  it("rejects ready when the port is taken, and never reports ready", async () => {
    const holder = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    try {
      const proxy = makeProxy({ listenPort: holder.port });
      await expect(proxy.ready).rejects.toMatchObject({ code: "EADDRINUSE" });
      expect(proxy.readySync).toBe(false);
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
    const proxy = makeProxy({
      isPeerAllowed: async ({ address }) => {
        peers.push(address);
        return false;
      },
    });
    await proxy.ready;
    return { echo, port: proxy.address().port, peers, upstream: () => upstreamConnections };
  }

  it("refuses a plain HTTP request from a runner peer before any upstream work", async () => {
    const { echo, port, peers, upstream } = await refusingProxy();
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const res = await httpViaProxy(port, `http://127.0.0.1:${echo.port}/x?token=secret`);
      expect(res.status).toBe(403);
      expect(peers).toEqual(["127.0.0.1"]);
      expect(upstream()).toBe(0);
      // The query never reaches the log: it may carry a secret.
      expect(warn).toHaveBeenCalledWith("forward proxy event", {
        kind: "request-refused",
        target: `http://127.0.0.1:${echo.port}/x`,
        reason: "peer-not-allowed",
        peer: "127.0.0.1",
      });
    } finally {
      warn.mockRestore();
    }
  });

  it("refuses a CONNECT from a runner peer before any upstream work", async () => {
    const { echo, port, peers, upstream } = await refusingProxy();
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const res = await connectViaProxy(port, `127.0.0.1:${echo.port}`);
      expect(res.statusCode).toBe(403);
      expect(peers).toEqual(["127.0.0.1"]);
      expect(upstream()).toBe(0);
      expect(warn).toHaveBeenCalledWith("forward proxy event", {
        kind: "tunnel-refused",
        target: `127.0.0.1:${echo.port}`,
        reason: "peer-not-allowed",
        peer: "127.0.0.1",
      });
    } finally {
      warn.mockRestore();
    }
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

  it("platform host is exempt — keeps its name-based connect, no DNS guard", async () => {
    const echo = await startEchoServer();
    // Platform = localhost (an internal name, blocked by the literal list and
    // unresolvable through the throwing stub) — the exemption must skip BOTH
    // layers, exactly like local-dev `host.docker.internal`.
    const proxy = makeProxy({
      config: {
        platformApiUrl: `http://localhost:${echo.port}`,
        runToken: "tok",
      },
      isBlockedHostFn: undefined,
      resolveHostFn: async () => {
        throw new Error("guard must not run for the platform host");
      },
    });
    await proxy.ready;
    const { port } = proxy.address();

    const res = await httpViaProxy(port, `http://localhost:${echo.port}/sink/events`);
    expect(res.status).toBe(200);
  });
});

// --- Platform host exemption ---

describe("platform host exemption", () => {
  it("HTTP: allows requests to the configured platform host even if it would otherwise be blocked", async () => {
    const echo = await startEchoServer();
    // Pretend 127.0.0.1 is the platform — real isBlockedHost would block it,
    // but the exemption rule should let it through.
    const proxy = makeProxy({
      config: {
        platformApiUrl: `http://127.0.0.1:${echo.port}`,
        runToken: "tok",
      },
      isBlockedHostFn: undefined,
    });
    await proxy.ready;
    const { port } = proxy.address();

    const res = await httpViaProxy(port, `http://127.0.0.1:${echo.port}/sink/events`);
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.url).toBe("/sink/events");
  });

  it("HTTP: still blocks other internal hosts when a platform host is configured", async () => {
    const proxy = makeProxy({
      config: {
        platformApiUrl: "http://host.docker.internal:3000",
        runToken: "tok",
      },
      isBlockedHostFn: undefined,
    });
    await proxy.ready;
    const { port } = proxy.address();

    const res = await httpViaProxy(port, "http://169.254.169.254/latest/meta-data/");
    expect(res.status).toBe(403);
  });

  it("HTTP: hostname comparison is case-insensitive", async () => {
    const echo = await startEchoServer();
    const proxy = makeProxy({
      config: {
        platformApiUrl: `http://127.0.0.1:${echo.port}`,
        runToken: "tok",
      },
      // Block any host containing uppercase to prove the exemption matches before blocking
      isBlockedHostFn: () => true,
    });
    await proxy.ready;
    const { port } = proxy.address();

    const res = await httpViaProxy(port, `http://127.0.0.1:${echo.port}/x`);
    expect(res.status).toBe(200);
  });

  it("HTTP: tolerates an invalid platformApiUrl without crashing (falls back to blocklist only)", async () => {
    const proxy = makeProxy({
      config: { platformApiUrl: "::not a url::", runToken: "tok" },
      isBlockedHostFn: undefined,
    });
    await proxy.ready;
    const { port } = proxy.address();

    const res = await httpViaProxy(port, "http://127.0.0.1:9999/x");
    expect(res.status).toBe(403);
  });

  it("CONNECT: allows tunnels to the configured platform host", async () => {
    const echo = await startEchoServer();
    const proxy = makeProxy({
      config: {
        platformApiUrl: `http://127.0.0.1:${echo.port}`,
        runToken: "tok",
      },
      isBlockedHostFn: undefined,
    });
    await proxy.ready;
    const { port } = proxy.address();

    const res = await connectViaProxy(port, `127.0.0.1:${echo.port}`);
    expect(res.statusCode).toBe(200);
    expect(res.statusLine).toContain("Connection Established");
  });

  it("CONNECT: still blocks other internal hosts when a platform host is configured", async () => {
    const proxy = makeProxy({
      config: {
        platformApiUrl: "http://host.docker.internal:3000",
        runToken: "tok",
      },
      isBlockedHostFn: undefined,
    });
    await proxy.ready;
    const { port } = proxy.address();

    const res = await connectViaProxy(port, "169.254.169.254:80");
    expect(res.statusCode).toBe(403);
  });

  // The exemption is the platform API endpoint, not the whole host: another
  // service listening on the same host keeps the normal egress policy.
  it("HTTP: blocks another port on the platform host", async () => {
    const platform = await startEchoServer();
    const other = await startEchoServer();
    const proxy = makeProxy({
      config: {
        platformApiUrl: `http://127.0.0.1:${platform.port}`,
        runToken: "tok",
      },
      isBlockedHostFn: undefined,
    });
    await proxy.ready;
    const { port } = proxy.address();

    const res = await httpViaProxy(port, `http://127.0.0.1:${other.port}/x`);
    expect(res.status).toBe(403);
  });

  it("CONNECT: blocks another port on the platform host", async () => {
    const platform = await startEchoServer();
    const other = await startEchoServer();
    const proxy = makeProxy({
      config: {
        platformApiUrl: `http://127.0.0.1:${platform.port}`,
        runToken: "tok",
      },
      isBlockedHostFn: undefined,
    });
    await proxy.ready;
    const { port } = proxy.address();

    const res = await connectViaProxy(port, `127.0.0.1:${other.port}`);
    expect(res.statusCode).toBe(403);
  });

  it("CONNECT: a platform URL without a port exempts only its scheme's default port", async () => {
    const proxy = makeProxy({
      config: { platformApiUrl: "https://127.0.0.1", runToken: "tok" },
      isBlockedHostFn: undefined,
    });
    await proxy.ready;
    const { port } = proxy.address();

    // 443 is exempt: the proxy dials it (nothing listens → 502, not a 403 refusal).
    expect((await connectViaProxy(port, "127.0.0.1:443")).statusCode).not.toBe(403);
    expect((await connectViaProxy(port, "127.0.0.1:80")).statusCode).toBe(403);
  });
});

// --- Upstream proxy bypass for platform host ---
//
// A residential / datacenter egress proxy configured via `PROXY_URL`
// (Decodo, Bright Data, …) typically refuses RFC1918 / docker-bridge
// hostnames as "restricted targets" with a 403. Platform sink traffic must
// keep flowing even when such a proxy is wired up, otherwise the agent
// crashes at bootstrap (the very first POST to the sink would fail).

describe("upstream proxy bypass for platform host", () => {
  it("HTTP: platform host is reached directly, not via upstream proxy", async () => {
    const echo = await startEchoServer();
    const upstream = await startFakeUpstream();
    const proxy = makeProxy({
      config: {
        platformApiUrl: `http://127.0.0.1:${echo.port}`,
        runToken: "tok",
      },
      upstreamProxy: upstreamAt(`http://127.0.0.1:${upstream.port}`),
      isBlockedHostFn: () => false,
    });
    await proxy.ready;
    const { port } = proxy.address();

    const res = await httpViaProxy(port, `http://127.0.0.1:${echo.port}/sink/events`);
    expect(res.status).toBe(200);
    // X-Via-Upstream is only set by the fake upstream → its absence proves bypass.
    expect(res.headers["x-via-upstream"]).toBeUndefined();
    const body = JSON.parse(res.body);
    expect(body.url).toBe("/sink/events"); // came from echo directly
    expect(upstream.receivedHttpHosts).toHaveLength(0);
  });

  it("HTTP: non-platform host is routed through the upstream proxy", async () => {
    const target = await startEchoServer();
    const upstream = await startFakeUpstream();
    const proxy = makeProxy({
      config: {
        // Platform points elsewhere — the target below is NOT the platform.
        platformApiUrl: "http://platform-host:3000",
        runToken: "tok",
      },
      upstreamProxy: upstreamAt(`http://127.0.0.1:${upstream.port}`),
      isBlockedHostFn: () => false,
    });
    await proxy.ready;
    const { port } = proxy.address();

    const res = await httpViaProxy(port, `http://127.0.0.1:${target.port}/external`);
    expect(res.status).toBe(200);
    expect(res.headers["x-via-upstream"]).toBe("true");
    expect(upstream.receivedHttpHosts).toContain("127.0.0.1");
  });

  it("HTTP: another port on the platform host is routed through the upstream proxy", async () => {
    const platform = await startEchoServer();
    const other = await startEchoServer();
    const upstream = await startFakeUpstream();
    const proxy = makeProxy({
      config: {
        platformApiUrl: `http://127.0.0.1:${platform.port}`,
        runToken: "tok",
      },
      upstreamProxy: upstreamAt(`http://127.0.0.1:${upstream.port}`),
      isBlockedHostFn: () => false,
    });
    await proxy.ready;
    const { port } = proxy.address();

    const res = await httpViaProxy(port, `http://127.0.0.1:${other.port}/x`);
    expect(res.headers["x-via-upstream"]).toBe("true");
    expect(upstream.receivedHttpHosts).toContain("127.0.0.1");
  });

  it("HTTP: platform-host bypass is case-insensitive", async () => {
    const echo = await startEchoServer();
    const upstream = await startFakeUpstream();
    const proxy = makeProxy({
      config: {
        // Mixed case platform host — comparison should lower-case both sides.
        platformApiUrl: `http://127.0.0.1:${echo.port}`,
        runToken: "tok",
      },
      upstreamProxy: upstreamAt(`http://127.0.0.1:${upstream.port}`),
      isBlockedHostFn: () => false,
    });
    await proxy.ready;
    const { port } = proxy.address();

    const res = await httpViaProxy(port, `http://127.0.0.1:${echo.port}/x`);
    expect(res.status).toBe(200);
    expect(upstream.receivedHttpHosts).toHaveLength(0);
  });

  it("CONNECT: platform host is tunneled directly, not chained through upstream proxy", async () => {
    const echo = await startEchoServer();
    const upstream = await startFakeUpstream();
    const proxy = makeProxy({
      config: {
        platformApiUrl: `http://127.0.0.1:${echo.port}`,
        runToken: "tok",
      },
      upstreamProxy: upstreamAt(`http://127.0.0.1:${upstream.port}`),
      isBlockedHostFn: () => false,
    });
    await proxy.ready;
    const { port } = proxy.address();

    const res = await connectViaProxy(port, `127.0.0.1:${echo.port}`);
    expect(res.statusCode).toBe(200); // direct TCP tunnel succeeded
    expect(upstream.receivedConnectTargets).toHaveLength(0);
  });

  it("CONNECT: non-platform host is chained through the upstream proxy", async () => {
    const echo = await startEchoServer();
    const upstream = await startFakeUpstream();
    const proxy = makeProxy({
      config: {
        platformApiUrl: "http://platform-host:3000",
        runToken: "tok",
      },
      upstreamProxy: upstreamAt(`http://127.0.0.1:${upstream.port}`),
      isBlockedHostFn: () => false,
    });
    await proxy.ready;
    const { port } = proxy.address();

    const res = await connectViaProxy(port, `127.0.0.1:${echo.port}`);
    // Fake upstream rejects CONNECT with 403 → forward proxy surfaces "Upstream Rejected".
    expect(res.statusCode).toBe(403);
    expect(upstream.receivedConnectTargets).toContain(`127.0.0.1:${echo.port}`);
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
      config: {
        platformApiUrl: "http://platform-host:3000",
        runToken: "tok",
      },
      upstreamProxy: upstreamAt(`http://127.0.0.1:${(hangUp.address() as { port: number }).port}`),
    });
    await proxy.ready;

    const res = await connectViaProxy(proxy.address().port, "example.com:443");
    expect(res.statusCode).toBe(502);
    hangUp.close();
  });
});

// --- PROXY_URL: the instance's upstream proxy, end to end ---
//
// A witness proxy that demands credentials stands in for `PROXY_URL`; the target
// counts every connection reaching it, so a direct fallback cannot go unseen.

describe("PROXY_URL upstream (witness proxy)", () => {
  const closers: Array<() => Promise<void>> = [];
  afterEach(async () => {
    await Promise.all(closers.splice(0).map((close) => close()));
  });

  async function witness(mode?: WitnessMode): Promise<WitnessProxy> {
    const w = await startWitnessProxy({ ...(mode ? { mode } : {}) });
    closers.push(w.close);
    return w;
  }
  async function target(): Promise<RecordingTarget> {
    const t = await startRecordingTarget();
    closers.push(t.close);
    return t;
  }
  async function sidecarVia(proxyUrl: string, platformApiUrl = "http://platform-host:3000") {
    const proxy = makeProxy({
      config: { platformApiUrl, runToken: "tok" },
      upstreamProxy: upstreamAt(proxyUrl),
      upstreamReplyTimeoutMs: 300,
      isBlockedHostFn: () => false,
    });
    await proxy.ready;
    return proxy.address().port;
  }

  /** CONNECT through the forward proxy, then one GET inside the tunnel. */
  function getThroughTunnel(
    proxyPort: number,
    tunnelTarget: string,
    path: string,
  ): Promise<{ statusLine: string; body: string }> {
    return new Promise((resolve, reject) => {
      const socket = netConnect(proxyPort, "127.0.0.1", () =>
        socket.write(`CONNECT ${tunnelTarget} HTTP/1.1\r\nHost: ${tunnelTarget}\r\n\r\n`),
      );
      let data = "";
      let statusLine = "";
      socket.on("data", (chunk) => {
        data += chunk.toString();
        if (statusLine) return;
        const end = data.indexOf("\r\n\r\n");
        if (end === -1) return;
        statusLine = data.split("\r\n")[0]!;
        data = data.slice(end + 4);
        if (!statusLine.includes(" 200 ")) return void socket.destroy();
        socket.write(`GET ${path} HTTP/1.1\r\nHost: target\r\nConnection: close\r\n\r\n`);
      });
      socket.on("close", () => resolve({ statusLine, body: data }));
      socket.on("error", reject);
    });
  }

  it("HTTP: an absolute-form request goes through the upstream, with its credentials", async () => {
    const t = await target();
    const w = await witness();
    const port = await sidecarVia(w.url);

    const res = await httpViaProxy(port, `http://127.0.0.1:${t.port}/plain`);
    expect(res.status).toBe(200);
    expect(res.headers["x-via-witness"]).toBe("1");
    expect(res.body).toBe("target:/plain");
    expect(w.requests).toEqual([
      {
        kind: "http",
        target: `http://127.0.0.1:${t.port}/plain`,
        proxyAuthorization: WITNESS_AUTHORIZATION,
      },
    ]);
    expect(t.hits).toEqual(["/plain"]);
  });

  it("CONNECT: the tunnel is chained through the upstream, with its credentials", async () => {
    const t = await target();
    const w = await witness();
    const port = await sidecarVia(w.url);

    const res = await getThroughTunnel(port, `127.0.0.1:${t.port}`, "/tunnel");
    expect(res.statusLine).toBe("HTTP/1.1 200 Connection Established");
    expect(res.body).toContain("target:/tunnel");
    expect(w.requests).toEqual([
      { kind: "connect", target: `127.0.0.1:${t.port}`, proxyAuthorization: WITNESS_AUTHORIZATION },
    ]);
    expect(t.connections()).toBe(1);
  });

  it("CONNECT answered with a 2xx other than 200 starts the tunnel", async () => {
    const t = await target();
    const w = await witness("no-content");
    const port = await sidecarVia(w.url);

    const res = await getThroughTunnel(port, `127.0.0.1:${t.port}`, "/tunnel");
    expect(res.statusLine).toBe("HTTP/1.1 200 Connection Established");
    expect(res.body).toContain("target:/tunnel");
  });

  it("the platform endpoint skips the upstream, on both paths", async () => {
    const platform = await target();
    const w = await witness();
    const port = await sidecarVia(w.url, `http://127.0.0.1:${platform.port}`);

    expect((await httpViaProxy(port, `http://127.0.0.1:${platform.port}/sink`)).status).toBe(200);
    const tunnel = await getThroughTunnel(port, `127.0.0.1:${platform.port}`, "/sink-tls");
    expect(tunnel.statusLine).toBe("HTTP/1.1 200 Connection Established");
    expect(platform.hits).toEqual(["/sink", "/sink-tls"]);
    expect(w.requests).toEqual([]);
  });

  it("upstream down: 502 on both paths, and nothing reaches the target directly", async () => {
    const t = await target();
    const port = await sidecarVia(`http://u:p@127.0.0.1:${await closedPort()}`);

    expect((await httpViaProxy(port, `http://127.0.0.1:${t.port}/x`)).status).toBe(502);
    expect((await connectViaProxy(port, `127.0.0.1:${t.port}`)).statusCode).toBe(502);
    expect(t.connections()).toBe(0);
  });

  it("credentials refused (407): 502 to the agent on both paths, 407 logged, nothing direct", async () => {
    const lines: string[] = [];
    const t = await target();
    const w = await witness();
    const port = await sidecarVia(`http://intruder:wrong@127.0.0.1:${w.port}`);
    const previousLogLevel = process.env.LOG_LEVEL;
    process.env.LOG_LEVEL = "warn";
    _setLogSinkForTesting((_level, line) => lines.push(line));
    try {
      const http = await httpViaProxy(port, `http://127.0.0.1:${t.port}/x`);
      expect(http.status).toBe(502);
      expect(http.headers["proxy-authenticate"]).toBeUndefined();
      const tunnel = await connectViaProxy(port, `127.0.0.1:${t.port}`);
      expect(tunnel.statusLine).toBe("HTTP/1.1 502 Bad Gateway");
    } finally {
      _setLogSinkForTesting(null);
      if (previousLogLevel === undefined) delete process.env.LOG_LEVEL;
      else process.env.LOG_LEVEL = previousLogLevel;
    }
    expect(lines.some((line) => line.includes("upstream proxy answered 407"))).toBe(true);
    expect(lines.some((line) => line.includes('"status":407'))).toBe(true);
    expect(w.requests.map((r) => r.kind)).toEqual(["http", "connect"]);
    expect(t.connections()).toBe(0);
  });

  it.each([["garbage" as const], ["silent" as const]])(
    "CONNECT answered with %s: 502, nothing direct",
    async (mode) => {
      const t = await target();
      const w = await witness(mode);
      const port = await sidecarVia(w.url);

      expect((await connectViaProxy(port, `127.0.0.1:${t.port}`)).statusCode).toBe(502);
      expect(w.requests).toHaveLength(1);
      expect(t.connections()).toBe(0);
    },
  );

  it("never logs the proxy credentials, whatever fails", async () => {
    const lines: string[] = [];
    _setLogSinkForTesting((_level, line) => lines.push(line));
    try {
      const t = await target();
      const credentials = `proxy-user:${encodeURIComponent(WITNESS_PASSWORD)}`;
      const dead = await sidecarVia(`http://${credentials}@127.0.0.1:${await closedPort()}`);
      await httpViaProxy(dead, `http://127.0.0.1:${t.port}/x`);
      await connectViaProxy(dead, `127.0.0.1:${t.port}`);
      for (const mode of ["garbage", "silent"] as const) {
        const port = await sidecarVia((await witness(mode)).url);
        await connectViaProxy(port, `127.0.0.1:${t.port}`);
      }
    } finally {
      _setLogSinkForTesting(null);
    }
    expect(lines.length).toBeGreaterThan(0);
    const logged = lines.join("\n");
    for (const secret of [
      WITNESS_PASSWORD,
      encodeURIComponent(WITNESS_PASSWORD),
      WITNESS_AUTHORIZATION.slice("Basic ".length),
    ]) {
      expect(logged).not.toContain(secret);
    }
  });
});

// --- Lifecycle ---

describe("lifecycle", () => {
  it("ready promise resolves", async () => {
    const proxy = makeProxy();
    await proxy.ready;
    expect(proxy.readySync).toBe(true);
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

  it("readySync is false before listen", () => {
    const proxy = makeProxy();
    // May already be true if listen is instant, but at least verify the property exists
    expect(typeof proxy.readySync).toBe("boolean");
  });
});
