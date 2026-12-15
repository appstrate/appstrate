// SPDX-License-Identifier: Apache-2.0

/**
 * Fixtures for the `PROXY_URL` tests: a witness upstream proxy that requires
 * `Proxy-Authorization` and records what it was asked, and a target that
 * records every connection reaching it, so a direct fallback cannot go unseen.
 */

import { createServer, request as httpRequest } from "node:http";
import type { IncomingMessage, Server as HttpServer, ServerResponse } from "node:http";
import { connect as netConnect } from "node:net";
import type { Socket } from "node:net";

import { parseUpstreamProxyUrl, type UpstreamProxy } from "@appstrate/afps-shared/upstream-proxy";

const WITNESS_USER = "proxy-user";
export const WITNESS_PASSWORD = "Wh1sper-P@ss";
export const WITNESS_AUTHORIZATION = `Basic ${btoa(`${WITNESS_USER}:${WITNESS_PASSWORD}`)}`;

/** The upstream `PROXY_URL` names, parsed by the production parser. */
export function upstreamAt(url: string): UpstreamProxy {
  const parsed = parseUpstreamProxyUrl(url);
  if (!parsed.ok || !parsed.proxy) throw new Error("test PROXY_URL must parse");
  return parsed.proxy;
}

/**
 * - `relay`: a real proxy (HTTP absolute-form + CONNECT), after checking the credentials (407 otherwise).
 * - `no-content`: as `relay`, but a CONNECT is answered 204, a 2xx that starts the tunnel too.
 * - `garbage`: answers a CONNECT with bytes that are no HTTP status line.
 * - `silent`: accepts the socket and never answers.
 */
export type WitnessMode = "relay" | "no-content" | "garbage" | "silent";

interface WitnessRequest {
  kind: "http" | "connect";
  /** Absolute URL (http) or `host:port` (connect). */
  target: string;
  proxyAuthorization: string | undefined;
}

export interface WitnessProxy {
  port: number;
  /** `http://user:pass@127.0.0.1:port`, the credentials percent-encoded. */
  url: string;
  requests: WitnessRequest[];
  close(): Promise<void>;
}

async function listen(server: HttpServer): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  return typeof addr === "object" && addr ? addr.port : 0;
}

function closer(server: HttpServer, sockets: Set<Socket>): () => Promise<void> {
  return () =>
    new Promise<void>((resolve) => {
      for (const s of sockets) s.destroy();
      server.close(() => resolve());
    });
}

/** With `refuseAfter`, the witness answers 407 to every request once it has relayed that many. */
export async function startWitnessProxy(
  opts: { mode?: WitnessMode; refuseAfter?: number } = {},
): Promise<WitnessProxy> {
  const mode = opts.mode ?? "relay";
  const requests: WitnessRequest[] = [];
  let relayed = 0;
  const admits = (proxyAuthorization: string | undefined) =>
    proxyAuthorization === WITNESS_AUTHORIZATION &&
    (opts.refuseAfter === undefined || relayed++ < opts.refuseAfter);
  const sockets = new Set<Socket>();

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const proxyAuthorization = req.headers["proxy-authorization"];
    requests.push({ kind: "http", target: req.url ?? "", proxyAuthorization });
    if (!admits(proxyAuthorization)) {
      res.writeHead(407, { "Proxy-Authenticate": 'Basic realm="witness"' });
      res.end("proxy authentication required");
      return;
    }
    const url = new URL(req.url ?? "");
    const headers = { ...req.headers };
    delete headers["proxy-authorization"];
    const upstream = httpRequest(
      {
        host: url.hostname,
        port: Number(url.port) || 80,
        path: url.pathname + url.search,
        method: req.method,
        headers,
      },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, { ...upRes.headers, "x-via-witness": "1" });
        upRes.pipe(res);
      },
    );
    upstream.on("error", () => {
      res.writeHead(502);
      res.end();
    });
    req.pipe(upstream);
  });
  server.on("connection", (socket: Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  server.on("connect", (req: IncomingMessage, client: Socket, head: Buffer) => {
    const proxyAuthorization = req.headers["proxy-authorization"];
    requests.push({ kind: "connect", target: req.url ?? "", proxyAuthorization });
    client.on("error", () => {});
    if (mode === "silent") return;
    if (mode === "garbage") {
      client.write("NOT-HTTP garbage\r\n\r\n");
      return;
    }
    if (!admits(proxyAuthorization)) {
      client.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
      return;
    }
    const [host, port] = [
      (req.url ?? "").replace(/:\d+$/, ""),
      Number(/:(\d+)$/.exec(req.url ?? "")?.[1]),
    ];
    const upstream = netConnect(port, host, () => {
      client.write(
        mode === "no-content"
          ? "HTTP/1.1 204 No Content\r\n\r\n"
          : "HTTP/1.1 200 Connection Established\r\n\r\n",
      );
      if (head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on("error", () => client.destroy());
    client.on("close", () => upstream.destroy());
  });
  const port = await listen(server);
  return {
    port,
    url: `http://${encodeURIComponent(WITNESS_USER)}:${encodeURIComponent(WITNESS_PASSWORD)}@127.0.0.1:${port}`,
    requests,
    close: closer(server, sockets),
  };
}

export interface RecordingTarget {
  port: number;
  /** TCP connections accepted, whatever was sent on them. */
  connections: () => number;
  /** Request paths served. */
  hits: string[];
  close(): Promise<void>;
}

/** An HTTP server answering `target:<path>` with `status` and counting every connection. */
export async function startRecordingTarget(status = 200): Promise<RecordingTarget> {
  const hits: string[] = [];
  const sockets = new Set<Socket>();
  let connections = 0;
  const server = createServer((req, res) => {
    hits.push(req.url ?? "");
    res.writeHead(status, { "Content-Type": "text/plain" });
    res.end(`target:${req.url}`);
  });
  server.on("connection", (socket: Socket) => {
    connections++;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  const port = await listen(server);
  return { port, connections: () => connections, hits, close: closer(server, sockets) };
}

/** A port nothing listens on (bound then released). */
export async function closedPort(): Promise<number> {
  const server = createServer();
  const port = await listen(server);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}
