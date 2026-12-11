// SPDX-License-Identifier: Apache-2.0

/**
 * The control relay (runner/relay.ts) — the one HTTP relay both hops of the
 * module use. Its path check, its refusals and its header filter are pure;
 * its streaming and cancellation are driven through real loopback servers
 * (a fake sidecar upstream and a server in front of `relay()`).
 */

import { afterEach, describe, it, expect } from "bun:test";
import { controlSubpath, relay, relayRefusal } from "../../runner/relay.ts";

const PREFIX = "/v1/sandboxes/sbx_1/control";

describe("controlSubpath", () => {
  it("returns the sidecar path below the prefix", () => {
    expect(controlSubpath(`${PREFIX}/mcp`, PREFIX)).toBe("/mcp");
    expect(controlSubpath(`${PREFIX}/workspace/a/b.txt`, PREFIX)).toBe("/workspace/a/b.txt");
    expect(controlSubpath(`${PREFIX}/workspace/dir/`, PREFIX)).toBe("/workspace/dir/");
    expect(controlSubpath(`${PREFIX}/file%20name`, PREFIX)).toBe("/file%20name");
    expect(controlSubpath(PREFIX, PREFIX)).toBe("/");
    expect(controlSubpath(`${PREFIX}/`, PREFIX)).toBe("/");
  });

  it("refuses a path that is not exactly under the prefix", () => {
    expect(controlSubpath("/v1/sandboxes/sbx_1/controlx/mcp", PREFIX)).toBeNull();
    expect(controlSubpath("/v1/sandboxes/sbx_2/control/mcp", PREFIX)).toBeNull();
    expect(controlSubpath("/v1/health", PREFIX)).toBeNull();
  });

  it("refuses dot segments, empty segments and backslashes", () => {
    for (const rest of ["/../stop", "/./mcp", "/a/../../x", "//evil.example/x", "/a//b", "/a\\b"]) {
      expect(controlSubpath(`${PREFIX}${rest}`, PREFIX)).toBeNull();
    }
  });

  it("refuses encodings a server would decode into a separator, a dot or a NUL", () => {
    for (const rest of [
      "/a%2Fb",
      "/a%2fb",
      "/a%5Cb",
      "/a%5cb",
      "/%2e%2e/x",
      "/%2E",
      "/a%00b",
      "/a%zz",
    ]) {
      expect(controlSubpath(`${PREFIX}${rest}`, PREFIX)).toBeNull();
    }
  });
});

describe("relayRefusal", () => {
  it("refuses CONNECT, TRACE and protocol upgrades", () => {
    expect(relayRefusal(new Request("http://x/a", { method: "TRACE" }))?.status).toBe(405);
    expect(relayRefusal(new Request("http://x/a", { method: "PROPFIND" }))?.status).toBe(405);
    const upgrade = new Request("http://x/a", {
      headers: { connection: "Upgrade", upgrade: "websocket" },
    });
    expect(relayRefusal(upgrade)?.status).toBe(400);
  });

  it("lets the plain methods through", () => {
    for (const method of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      expect(relayRefusal(new Request("http://x/a", { method }))).toBeNull();
    }
  });
});

describe("relay — the upstream request", () => {
  function recordingFetch(response: Response = new Response("ok")) {
    const seen: { url: string; init: RequestInit & { unix?: string; decompress?: boolean } }[] = [];
    return {
      seen,
      fetchFn: async (url: string, init: RequestInit & { unix?: string; decompress?: boolean }) => {
        seen.push({ url, init });
        return response;
      },
    };
  }

  it("targets the given origin with the checked path and the query, never a request-chosen host", async () => {
    const { seen, fetchFn } = recordingFetch();
    const request = new Request(`http://attacker.example:22${PREFIX}/mcp?x=1`, {
      headers: { host: "attacker.example:22" },
    });
    await relay(request, "/mcp", { origin: "http://10.231.0.2:8080", pathPrefix: "" }, fetchFn);
    expect(seen[0]!.url).toBe("http://10.231.0.2:8080/mcp?x=1");
    expect(seen[0]!.init.redirect).toBe("manual");
    expect(seen[0]!.init.decompress).toBe(false);
  });

  it("drops this hop's bearer, Host, framing and hop-by-hop headers, keeps the sidecar token, adds this hop's own", async () => {
    const { seen, fetchFn } = recordingFetch();
    const request = new Request("http://x/mcp", {
      method: "POST",
      body: "{}",
      headers: {
        authorization: "Bearer hop-secret",
        "x-appstrate-sidecar-auth": "sidecar-secret",
        "content-type": "application/json",
        connection: "keep-alive, x-private",
        "x-private": "1",
        "keep-alive": "timeout=5",
        te: "trailers",
        "proxy-authorization": "Basic x",
        "transfer-encoding": "chunked",
      },
    });
    await relay(
      request,
      "/mcp",
      {
        origin: "http://d",
        pathPrefix: "/v1/sandboxes/s/control",
        headers: { authorization: "Bearer next" },
      },
      fetchFn,
    );
    const headers = new Headers(seen[0]!.init.headers);
    expect(seen[0]!.url).toBe("http://d/v1/sandboxes/s/control/mcp");
    expect(headers.get("authorization")).toBe("Bearer next");
    expect(headers.get("x-appstrate-sidecar-auth")).toBe("sidecar-secret");
    expect(headers.get("content-type")).toBe("application/json");
    for (const dropped of [
      "host",
      "connection",
      "x-private",
      "keep-alive",
      "te",
      "proxy-authorization",
      "transfer-encoding",
      "content-length",
    ]) {
      expect(headers.has(dropped)).toBe(false);
    }
  });

  it("hands a redirect back instead of following it", async () => {
    const { fetchFn } = recordingFetch(
      new Response(null, { status: 302, headers: { location: "http://169.254.169.254/" } }),
    );
    const res = await relay(
      new Request("http://x/a"),
      "/a",
      { origin: "http://d", pathPrefix: "" },
      fetchFn,
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("http://169.254.169.254/");
  });

  it("answers 502 naming no header when the upstream is unreachable", async () => {
    const errors: string[] = [];
    const res = await relay(
      new Request("http://x/a", { headers: { "x-appstrate-sidecar-auth": "sidecar-secret" } }),
      "/a",
      { origin: "http://d", pathPrefix: "", headers: { authorization: "Bearer hop-secret" } },
      async () => {
        throw new Error("connect ECONNREFUSED");
      },
      (message) => errors.push(message),
    );
    expect(res.status).toBe(502);
    const text = await res.text();
    expect(text).not.toContain("secret");
    expect(errors.join(" ")).not.toContain("secret");
  });
});

describe("relay — streaming and cancellation through real servers", () => {
  const servers: { stop: (force?: boolean) => unknown }[] = [];
  afterEach(() => {
    for (const server of servers.splice(0)) server.stop(true);
  });

  /** A loopback server in front of `relay()`, targeting `upstreamPort`. */
  function relayServer(upstreamPort: number) {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      fetch: (request) =>
        relay(request, new URL(request.url).pathname, {
          origin: `http://127.0.0.1:${upstreamPort}`,
          pathPrefix: "",
        }),
    });
    servers.push(server);
    return server;
  }

  it("streams the request body upstream before the client has finished sending it", async () => {
    let releaseSecond!: () => void;
    const secondMayGo = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const reader = request.body!.getReader();
        const first = await reader.read();
        // The first chunk arrived while the client still holds the second.
        releaseSecond();
        let rest = "";
        for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
          rest += new TextDecoder().decode(chunk.value);
        }
        return new Response(`${new TextDecoder().decode(first.value)}|${rest}`);
      },
    });
    servers.push(upstream);
    const front = relayServer(upstream.port as number);

    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(new TextEncoder().encode("first"));
        await secondMayGo;
        controller.enqueue(new TextEncoder().encode("second"));
        controller.close();
      },
    });
    const res = await fetch(`http://127.0.0.1:${front.port}/mcp`, {
      method: "POST",
      body,
      duplex: "half",
    } as RequestInit);
    expect(await res.text()).toBe("first|second");
  });

  it("closes the upstream request when the client goes away before any response", async () => {
    let upstreamClosed!: () => void;
    const closed = new Promise<void>((resolve) => {
      upstreamClosed = resolve;
    });
    let reached!: () => void;
    const upstreamReached = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      fetch(request) {
        request.signal.addEventListener("abort", () => upstreamClosed());
        reached();
        // Never answers: only the client going away ends it.
        return new Promise<Response>(() => {});
      },
    });
    servers.push(upstream);
    const front = relayServer(upstream.port as number);

    const controller = new AbortController();
    const pending = fetch(`http://127.0.0.1:${front.port}/mcp`, {
      signal: controller.signal,
    }).catch(() => null);
    await upstreamReached;
    controller.abort();
    await pending;
    const outcome = await Promise.race([
      closed.then(() => "closed"),
      Bun.sleep(3_000).then(() => "still open"),
    ]);
    expect(outcome).toBe("closed");
  });

  it("streams the response back before the upstream has finished, and closing the request closes the upstream", async () => {
    let upstreamClosed!: () => void;
    const closed = new Promise<void>((resolve) => {
      upstreamClosed = resolve;
    });
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      fetch(request) {
        request.signal.addEventListener("abort", () => upstreamClosed());
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("event: one\n\n"));
              // Never finishes on its own: only the client going away ends it.
            },
            cancel() {
              upstreamClosed();
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    servers.push(upstream);
    const front = relayServer(upstream.port as number);

    const controller = new AbortController();
    const res = await fetch(`http://127.0.0.1:${front.port}/mcp`, { signal: controller.signal });
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe("event: one\n\n");

    controller.abort();
    const outcome = await Promise.race([
      closed.then(() => "closed"),
      Bun.sleep(3_000).then(() => "still open"),
    ]);
    expect(outcome).toBe("closed");
  });
});
