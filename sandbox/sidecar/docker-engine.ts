// SPDX-License-Identifier: Apache-2.0

/**
 * The sidecar's HTTP client for the Docker Engine API, for calls whose bodies are streamed (the
 * workspace gateway's archives). Every call opens a connection of its own and closes it after: the
 * engine may answer a write before it has read its body, which leaves that connection unusable,
 * and no later call may inherit it.
 *
 * A call without a request body (the archive reads, the stats) goes over `node:http`: Bun's
 * `fetch` keeps every byte of a response it has received until the response ends, so a 64 MiB
 * archive would cost the sidecar more than 64 MiB however fast it is read, and the sidecar runs in
 * 256 MiB. Here the response is read as its consumer pulls it, the socket paused in between.
 *
 * A call with a request body (the archive writes, whose answers are a few bytes) goes over
 * `fetch` with `keepalive: false`: it sends a streamed body as the consumer of the engine reads
 * it, and still reads the answer of an engine that refused before reading the whole body, where
 * `node:http` reports only a reset connection.
 */

import { request as httpRequest, type IncomingMessage } from "node:http";

/** A `fetch`-shaped call to an Engine API path. */
export type EngineFetch = (path: string, init?: RequestInit) => Promise<Response>;

type Target = { socketPath: string } | { host: string; port: number };

/** Statuses whose response carries no body (`Response` refuses one). */
const NO_BODY_STATUS = new Set([101, 204, 205, 304]);

/** `res` as a web stream that reads the socket only when its consumer pulls. */
function pulledBody(res: IncomingMessage): ReadableStream<Uint8Array> {
  res.pause();
  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        res.on("data", (chunk: Buffer) => {
          controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.length));
          res.pause();
        });
        res.on("end", () => controller.close());
        res.on("error", (err) => controller.error(err));
      },
      pull() {
        res.resume();
      },
      cancel() {
        res.destroy();
      },
    },
    { highWaterMark: 0 },
  );
}

/** A call without a request body, its response pulled. */
function pulledRequest(target: Target, path: string, init: RequestInit): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    const method = init.method ?? "GET";
    const headers: Record<string, string> = { host: "docker" };
    new Headers(init.headers).forEach((value, key) => {
      headers[key] = value;
    });
    const req = httpRequest({
      ...target,
      path,
      method,
      headers,
      agent: false,
      ...(init.signal ? { signal: init.signal } : {}),
    });
    let answered = false;
    req.on("response", (res) => {
      answered = true;
      const status = res.statusCode ?? 502;
      const responseHeaders = new Headers();
      for (const [key, value] of Object.entries(res.headers)) {
        if (value === undefined) continue;
        for (const one of Array.isArray(value) ? value : [value]) responseHeaders.append(key, one);
      }
      const empty = method === "HEAD" || NO_BODY_STATUS.has(status);
      if (empty) res.resume();
      resolve(new Response(empty ? null : pulledBody(res), { status, headers: responseHeaders }));
    });
    req.on("error", (err) => {
      if (!answered) reject(err);
    });
    req.end();
  });
}

/** How the sidecar reaches the Docker engine: `DOCKER_HOST` (`unix://` or `tcp://`), else the socket. */
export function dockerEngineFetch(env: NodeJS.ProcessEnv = process.env): EngineFetch {
  const host = env.DOCKER_HOST;
  let target: Target;
  let sent: (path: string, init: RequestInit) => Promise<Response>;
  if (host?.startsWith("tcp://")) {
    const url = new URL(`http://${host.slice("tcp://".length)}`);
    target = { host: url.hostname, port: Number(url.port || 2375) };
    sent = (path, init) => fetch(`${url.origin}${path}`, { ...init, keepalive: false });
  } else {
    const socketPath = host?.startsWith("unix://")
      ? host.slice("unix://".length)
      : "/var/run/docker.sock";
    target = { socketPath };
    sent = (path, init) =>
      fetch(`http://docker${path}`, { ...init, keepalive: false, unix: socketPath } as RequestInit);
  }
  return (path, init = {}) =>
    init.body === undefined || init.body === null
      ? pulledRequest(target, path, init)
      : sent(path, init);
}
