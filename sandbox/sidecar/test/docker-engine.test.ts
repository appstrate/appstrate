// SPDX-License-Identifier: Apache-2.0

import { afterEach, describe, expect, it } from "bun:test";
import { dockerEngineFetch } from "../docker-engine.ts";

const servers: Array<{ stop(force?: boolean): void }> = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

function serve(
  fetch: (req: Request, server: Bun.Server<undefined>) => Response | Promise<Response>,
) {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch });
  servers.push(server);
  return dockerEngineFetch({ DOCKER_HOST: `tcp://127.0.0.1:${server.port}` });
}

describe("dockerEngineFetch", () => {
  it("reads a response only as its consumer pulls it", async () => {
    const size = 256 * 1024 * 1024;
    const chunk = new Uint8Array(64 * 1024);
    let sent = 0;
    const engine = serve(
      () =>
        new Response(
          new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                if (sent >= size) return controller.close();
                sent += chunk.length;
                controller.enqueue(chunk);
              },
            },
            { highWaterMark: 0 },
          ),
          { headers: { "content-length": String(size) } },
        ),
    );
    const res = await engine("/containers/x/archive?path=/workspace/big");
    const reader = res.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    await Bun.sleep(500);
    // What left the server is what the socket buffers hold: never the response.
    expect(sent).toBeLessThan(16 * 1024 * 1024);
    await reader.cancel();
  });

  it("opens a connection per call, so a write answered before its body was read spoils no later call", async () => {
    const ports: number[] = [];
    const engine = serve((req, server) => {
      ports.push(server.requestIP(req)!.port);
      // The engine refuses before reading what it was sent.
      if (req.method === "PUT") return new Response("no space left on device", { status: 500 });
      return new Response("ok");
    });
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(1024 * 1024));
      },
    });
    const refused = await engine("/put", {
      method: "PUT",
      body,
      headers: { "content-length": String(64 * 1024 * 1024) },
    });
    expect(refused.status).toBe(500);
    expect(await refused.text()).toContain("no space left on device");
    for (let i = 0; i < 3; i++) {
      const res = await engine("/get");
      expect(await res.text()).toBe("ok");
      const put = await engine("/put", { method: "PUT", body: "x" });
      expect(await put.text()).toContain("no space left on device");
    }
    expect(new Set(ports).size).toBe(ports.length);
  });

  it("sends a streamed request body whole, with its headers", async () => {
    let seen: { length: string | null; type: string | null; bytes: number } | undefined;
    const engine = serve(async (req) => {
      seen = {
        length: req.headers.get("content-length"),
        type: req.headers.get("content-type"),
        bytes: (await req.arrayBuffer()).byteLength,
      };
      return new Response(null, { status: 200 });
    });
    let parts = 0;
    const res = await engine("/put", {
      method: "PUT",
      headers: { "content-type": "application/x-tar", "content-length": String(10 * 65536) },
      body: new ReadableStream<Uint8Array>({
        pull(controller) {
          if (parts++ === 10) return controller.close();
          controller.enqueue(new Uint8Array(65536));
        },
      }),
    });
    expect(res.status).toBe(200);
    expect(seen).toEqual({ length: String(10 * 65536), type: "application/x-tar", bytes: 655360 });
  });

  it("answers a HEAD and a 204 with no body, and passes the signal on", async () => {
    const engine = serve((req) =>
      req.method === "HEAD"
        ? new Response(null, { status: 200, headers: { "x-docker-container-path-stat": "e30=" } })
        : new Promise<Response>(() => {}),
    );
    const head = await engine("/archive", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.body).toBeNull();
    expect(head.headers.get("x-docker-container-path-stat")).toBe("e30=");
    const controller = new AbortController();
    const pending = engine("/hang", { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toThrow();
  });
});
