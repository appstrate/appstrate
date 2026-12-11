// SPDX-License-Identifier: Apache-2.0

/**
 * The `appstrate-runner` HTTP surface (runner/server.ts) against a fake
 * engine: bearer auth on every route, body validation, error mapping, and
 * the control relay — one sandbox, its guest's control port only. Most
 * cases go through `app.request()`; the ones about what a raw HTTP request
 * line can carry (absolute-form targets, encoded slashes, CONNECT,
 * smuggling) go through a real loopback server and a raw socket.
 */

import { afterEach, describe, it, expect } from "bun:test";
import { connect } from "node:net";
import type { SandboxStartSpec } from "@appstrate/core/platform-types";
import { createRunnerApp, type SandboxEngine } from "../../runner/server.ts";
import {
  RUNNER_PROTOCOL_VERSION,
  RUNNER_ROUTES,
  SandboxExistsError,
  healthResponseSchema,
  listSandboxesResponseSchema,
} from "../../runner/protocol.ts";
import type { RelayFetch } from "../../runner/relay.ts";

const TOKEN = "unit-test-daemon-token-0123456789";
const AUTH = { authorization: `Bearer ${TOKEN}` };
const GUEST_A = "http://10.231.0.2:8080";
const GUEST_B = "http://10.231.0.6:8080";

const SPEC: SandboxStartSpec = {
  id: "run_a",
  sidecar: { runToken: "run-token-value" },
  workspace: true,
  resources: { memoryBytes: 1_073_741_824, nanoCpus: 1_000_000_000 },
  maxLifetimeSeconds: 600,
};

interface Upstream {
  url: string;
  init: RequestInit;
}

function fakeEngine(overrides: Partial<SandboxEngine> = {}) {
  const calls: { method: string; arg?: unknown }[] = [];
  const engine: SandboxEngine = {
    startSandbox: async (spec) => {
      calls.push({ method: "startSandbox", arg: spec });
    },
    stopSandbox: async (id) => {
      calls.push({ method: "stopSandbox", arg: id });
    },
    listSandboxes: async () => {
      calls.push({ method: "listSandboxes" });
      return ["run_a", "run_b"];
    },
    reapExited: async () => 3,
    controlUpstream: (id) => {
      const origin = id === "run_a" ? GUEST_A : id === "run_b" ? GUEST_B : null;
      return origin ? { origin, signal: new AbortController().signal } : null;
    },
    ...overrides,
  };
  return { engine, calls };
}

function makeApp(overrides: Partial<SandboxEngine> = {}, relayResponse = () => new Response("ok")) {
  const { engine, calls } = fakeEngine(overrides);
  const upstream: Upstream[] = [];
  const relayFetch: RelayFetch = async (url, init) => {
    upstream.push({ url, init });
    return relayResponse();
  };
  const app = createRunnerApp({
    engine,
    token: TOKEN,
    health: { platformReachable: true, guestPathVerified: true },
    artifactsVersion: "1.2.3",
    relayFetch,
  });
  return { app, calls, upstream };
}

const post = (body: unknown, headers: Record<string, string> = AUTH) => ({
  method: "POST",
  headers: { ...headers, "content-type": "application/json" },
  body: JSON.stringify(body),
});

describe("bearer auth", () => {
  it("refuses every route — the relay included — without the daemon token, and never echoes a token", async () => {
    const { app, calls, upstream } = makeApp();
    const requests: [string, RequestInit][] = [
      [RUNNER_ROUTES.health, {}],
      [RUNNER_ROUTES.startSandbox, post(SPEC, {})],
      [RUNNER_ROUTES.listSandboxes, {}],
      [RUNNER_ROUTES.stopSandbox, post({ id: "run_a" }, {})],
      [RUNNER_ROUTES.reapSandboxes, { method: "POST" }],
      ["/v1/sandboxes/run_a/control/health", {}],
      [
        "/v1/sandboxes/run_a/control/mcp",
        { method: "POST", headers: { "x-appstrate-sidecar-auth": "sidecar-token-value" } },
      ],
      ["/v1/sandboxes/run_a/control/health", { headers: { authorization: "Bearer wrong-token" } }],
    ];
    for (const [path, init] of requests) {
      const res = await app.request(path, init);
      expect(res.status).toBe(401);
      const text = await res.text();
      expect(text).not.toContain("token-value");
      expect(text).not.toContain("wrong-token");
    }
    expect(calls).toEqual([]);
    expect(upstream).toEqual([]);
  });
});

describe("health", () => {
  it("reports the protocol, the probe facts and the artifacts release", async () => {
    const { app } = makeApp();
    const body = healthResponseSchema.parse(
      await (await app.request(RUNNER_ROUTES.health, { headers: AUTH })).json(),
    );
    expect(body).toEqual({
      ok: true,
      adapter: "firecracker",
      protocol: RUNNER_PROTOCOL_VERSION,
      initialized: true,
      platformReachable: true,
      guestPathVerified: true,
      artifactsVersion: "1.2.3",
    });
  });
});

describe("POST /v1/sandboxes", () => {
  it("hands the start spec to the engine verbatim", async () => {
    const { app, calls } = makeApp();
    const res = await app.request(RUNNER_ROUTES.startSandbox, post(SPEC));
    expect(res.status).toBe(204);
    expect(calls).toEqual([{ method: "startSandbox", arg: SPEC }]);
  });

  it("refuses an unsafe id, an unknown key or a non-positive lifetime — naming the field, never a value", async () => {
    const { app, calls } = makeApp();
    for (const body of [
      { ...SPEC, id: "../etc" },
      { ...SPEC, id: "a%2Fb" },
      { ...SPEC, extra: 1 },
      { ...SPEC, maxLifetimeSeconds: 0 },
      { ...SPEC, resources: { memoryBytes: 1.5, nanoCpus: 1 } },
      { ...SPEC, sidecar: {} },
    ]) {
      const res = await app.request(RUNNER_ROUTES.startSandbox, post(body));
      expect(res.status).toBe(400);
      expect(await res.text()).not.toContain("run-token-value");
    }
    expect(calls).toEqual([]);
  });

  it("maps a duplicate start to 409", async () => {
    const { app } = makeApp({
      startSandbox: async (spec) => {
        throw new SandboxExistsError(spec.id);
      },
    });
    expect((await app.request(RUNNER_ROUTES.startSandbox, post(SPEC))).status).toBe(409);
  });

  it("maps a start failure to 500 with a stable code, never the engine's message", async () => {
    const { app } = makeApp({
      startSandbox: async () => {
        throw new Error(
          "Host command failed (1): mkfs.ext4 /var/lib/appstrate-runner/run_a/config.img",
        );
      },
    });
    const res = await app.request(RUNNER_ROUTES.startSandbox, post(SPEC));
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: string; code: string };
    expect(body.code).toBe("sandbox_start_failed");
    expect(body.error).not.toContain("/var/lib");
    expect(body.error).not.toContain("mkfs");
  });

  it("maps any other route failure to 500 with a stable code, never the engine's message", async () => {
    const { app } = makeApp({
      stopSandbox: async () => {
        throw new Error("ip link del afc3: /sys/class/net busy");
      },
    });
    const res = await app.request(RUNNER_ROUTES.stopSandbox, post({ id: "run_a" }));
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: string; code: string };
    expect(body.code).toBe("runner_failed");
    expect(JSON.stringify(body)).not.toContain("/sys/class");
  });

  it("caps the JSON body", async () => {
    const { app } = makeApp();
    const huge = { ...SPEC, sidecar: { runToken: "x".repeat(5 * 1024 * 1024) } };
    expect((await app.request(RUNNER_ROUTES.startSandbox, post(huge))).status).toBe(413);
  });
});

describe("GET /v1/sandboxes", () => {
  it("answers the ids the engine holds", async () => {
    const { app, calls } = makeApp();
    const res = await app.request(RUNNER_ROUTES.listSandboxes, { headers: AUTH });
    expect(res.status).toBe(200);
    expect(listSandboxesResponseSchema.parse(await res.json())).toEqual({
      sandboxes: ["run_a", "run_b"],
    });
    expect(calls).toEqual([{ method: "listSandboxes" }]);
  });

  it("answers a failure, never an empty list, when the engine cannot list", async () => {
    const { app } = makeApp({
      listSandboxes: async () => {
        throw new Error("state dir /var/lib/appstrate-runner unreadable");
      },
    });
    const res = await app.request(RUNNER_ROUTES.listSandboxes, { headers: AUTH });
    expect(res.status).toBe(500);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.code).toBe("runner_failed");
    expect(body).not.toHaveProperty("sandboxes");
    expect(JSON.stringify(body)).not.toContain("/var/lib");
  });
});

describe("POST /v1/sandboxes/stop and /reap", () => {
  it("stops by id — an unknown id is a 204 like a live one", async () => {
    const { app, calls } = makeApp();
    expect((await app.request(RUNNER_ROUTES.stopSandbox, post({ id: "run_a" }))).status).toBe(204);
    expect((await app.request(RUNNER_ROUTES.stopSandbox, post({ id: "never" }))).status).toBe(204);
    expect(calls).toEqual([
      { method: "stopSandbox", arg: "run_a" },
      { method: "stopSandbox", arg: "never" },
    ]);
  });

  it("reports how many exited sandboxes it reaped", async () => {
    const { app } = makeApp();
    const res = await app.request(RUNNER_ROUTES.reapSandboxes, { method: "POST", headers: AUTH });
    expect(await res.json()).toEqual({ sandboxes: 3 });
  });
});

describe("control relay", () => {
  it("relays to that sandbox's guest control port only, with the sidecar token and without the daemon token", async () => {
    const { app, upstream } = makeApp();
    const res = await app.request("/v1/sandboxes/run_a/control/mcp?x=1", {
      method: "POST",
      headers: {
        ...AUTH,
        "x-appstrate-sidecar-auth": "sidecar-token-value",
        host: "10.231.0.6:22",
        "content-type": "application/json",
      },
      body: "{}",
    });
    expect(res.status).toBe(200);
    expect(upstream).toHaveLength(1);
    expect(upstream[0]!.url).toBe(`${GUEST_A}/mcp?x=1`);
    const headers = new Headers(upstream[0]!.init.headers);
    expect(headers.get("x-appstrate-sidecar-auth")).toBe("sidecar-token-value");
    expect(headers.has("authorization")).toBe(false);
    expect(headers.has("host")).toBe(false);
  });

  it("answers 404 for a sandbox the engine does not run, without any upstream request", async () => {
    const { app, upstream } = makeApp();
    const res = await app.request("/v1/sandboxes/run_zzz/control/health", { headers: AUTH });
    expect(res.status).toBe(404);
    expect(upstream).toEqual([]);
  });

  it("opens a fresh guest connection for every relayed request, reusing none", async () => {
    const { app, upstream } = makeApp();
    await app.request("/v1/sandboxes/run_a/control/health", { headers: AUTH });
    await app.request("/v1/sandboxes/run_a/control/health", { headers: AUTH });
    expect(upstream).toHaveLength(2);
    for (const call of upstream) {
      expect((call.init as { keepalive?: boolean }).keepalive).toBe(false);
    }
  });

  it("keeps each sandbox on its own guest", async () => {
    const { app, upstream } = makeApp();
    await app.request("/v1/sandboxes/run_b/control/health", { headers: AUTH });
    expect(upstream[0]!.url).toBe(`${GUEST_B}/health`);
  });

  it("refuses an upgrade and the unrelayed methods", async () => {
    const { app, upstream } = makeApp();
    const upgrade = await app.request("/v1/sandboxes/run_a/control/mcp", {
      headers: { ...AUTH, connection: "Upgrade", upgrade: "websocket" },
    });
    expect(upgrade.status).toBe(400);
    const trace = await app.request("/v1/sandboxes/run_a/control/mcp", {
      method: "TRACE",
      headers: AUTH,
    });
    expect(trace.status).toBe(405);
    expect(upstream).toEqual([]);
  });

  it("hands a redirect back instead of following it", async () => {
    const { app } = makeApp(
      {},
      () => new Response(null, { status: 307, headers: { location: "http://10.231.0.6:22/" } }),
    );
    const res = await app.request("/v1/sandboxes/run_a/control/health", { headers: AUTH });
    expect(res.status).toBe(307);
  });
});

describe("control relay — raw HTTP request lines", () => {
  const servers: { stop: (force?: boolean) => unknown }[] = [];
  afterEach(() => {
    for (const server of servers.splice(0)) server.stop(true);
  });

  function serve() {
    const made = makeApp();
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: made.app.fetch });
    servers.push(server);
    return { ...made, port: server.port as number };
  }

  /** Send raw bytes, return the status line of the first response. */
  function raw(port: number, bytes: string): Promise<string> {
    return new Promise((resolve) => {
      const socket = connect(port, "127.0.0.1", () => socket.write(bytes));
      let out = "";
      socket.on("data", (chunk) => {
        out += chunk.toString();
      });
      socket.on("end", () => resolve(out.split("\r\n")[0] ?? ""));
      socket.on("error", () => resolve(out.split("\r\n")[0] ?? ""));
      setTimeout(() => socket.end(), 500);
    });
  }

  const head = (line: string, extra = "") =>
    `${line}\r\nHost: guest\r\nAuthorization: Bearer ${TOKEN}\r\n${extra}Connection: close\r\n\r\n`;

  it("ignores the authority of an absolute-form target: the guest is the engine's, not the request's", async () => {
    const { port, upstream } = serve();
    await raw(
      port,
      head("GET http://169.254.169.254:80/v1/sandboxes/run_a/control/health HTTP/1.1"),
    );
    expect(upstream.map((u) => u.url)).toEqual([`${GUEST_A}/health`]);
  });

  it("refuses an encoded slash or backslash in the sidecar path", async () => {
    const { port, upstream } = serve();
    expect(
      await raw(port, head("GET /v1/sandboxes/run_a/control/a%2F..%2F..%2Fstop HTTP/1.1")),
    ).toContain("400");
    expect(await raw(port, head("GET /v1/sandboxes/run_a/control/a%5Cb HTTP/1.1"))).toContain(
      "400",
    );
    expect(upstream).toEqual([]);
  });

  it("refuses CONNECT", async () => {
    const { port, upstream } = serve();
    expect(await raw(port, head("CONNECT 10.231.0.2:22 HTTP/1.1"))).not.toContain("200");
    expect(upstream).toEqual([]);
  });

  it("relays one request per request, never a second one smuggled in a chunked body", async () => {
    const { port, upstream } = serve();
    const smuggled = "GET /v1/sandboxes/run_b/control/health HTTP/1.1\r\nHost: guest\r\n\r\n";
    const chunk = `0\r\n\r\n${smuggled}`;
    await raw(
      port,
      `POST /v1/sandboxes/run_a/control/mcp HTTP/1.1\r\nHost: guest\r\nAuthorization: Bearer ${TOKEN}\r\n` +
        `Content-Length: ${chunk.length}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n${chunk}`,
    );
    // Either the server refuses the ambiguous framing, or it relays exactly
    // the one request — the smuggled one (no daemon token) never reaches a guest.
    expect(upstream.length).toBeLessThanOrEqual(1);
    expect(upstream.every((u) => u.url === `${GUEST_A}/mcp`)).toBe(true);
    for (const u of upstream) {
      const headers = new Headers(u.init.headers);
      expect(headers.has("transfer-encoding")).toBe(false);
      expect(headers.has("content-length")).toBe(false);
    }
  });
});
