// SPDX-License-Identifier: Apache-2.0

/**
 * The platform's `firecracker` sandbox backend against a fake daemon at the
 * HTTP boundary: the REAL daemon app (runner/server.ts) served on loopback
 * (TCP or a Unix socket) with a fake engine behind it, and a fake sidecar
 * the engine names as the guest's control port. The backend's control URL
 * is exercised end to end — platform forwarder → daemon relay → "guest".
 */

import { afterEach, beforeEach, describe, it, expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:net";
import type { SandboxStartSpec } from "@appstrate/core/platform-types";
import { networkInterfaces } from "node:os";
import { SIDECAR_AUTH_HEADER } from "@appstrate/core/sidecar-types";
import { RemoteFirecrackerSandboxBackend } from "../../remote-sandbox-backend.ts";
import { createControlForwarderHandler } from "../../control-forwarder.ts";
import { _resetRemoteEnvCacheForTesting } from "../../remote-env.ts";
import { createRunnerApp, type SandboxEngine } from "../../runner/server.ts";
import { RUNNER_PROTOCOL_VERSION, SandboxExistsError } from "../../runner/protocol.ts";

const DAEMON_TOKEN = "remote-backend-daemon-token-0123456789";
const SIDECAR_TOKEN = "sidecar-token-for-this-run";
const ENV_KEYS = ["FIRECRACKER_RUNNER_URL", "FIRECRACKER_RUNNER_TOKEN"] as const;

const spec = (id: string): SandboxStartSpec => ({
  id,
  sidecar: { runToken: "run-token-value" },
  workspace: false,
  resources: null,
  maxLifetimeSeconds: 600,
});

type Server = ReturnType<typeof Bun.serve>;
const servers: Server[] = [];
const backends: RemoteFirecrackerSandboxBackend[] = [];
let savedEnv: Record<string, string | undefined> = {};
let socketDir: string | undefined;

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
});

afterEach(async () => {
  for (const backend of backends.splice(0)) await backend.shutdown();
  for (const server of servers.splice(0)) server.stop(true);
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  _resetRemoteEnvCacheForTesting();
  if (socketDir) await rm(socketDir, { recursive: true, force: true });
  socketDir = undefined;
});

/** A response that sends one line and never ends — an open stream a stopped guest never closes. */
function endlessStream(): Response {
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("first\n"));
      },
    }),
  );
}

/** Read the first chunk of `res`, run `cut`, then report whether the next read failed (stream cut) within 2 s. */
async function cutAfterFirstChunk(res: Response, cut: () => unknown): Promise<string> {
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  await reader.read();
  const cutting = Promise.resolve(cut());
  const outcome = await Promise.race([
    reader.read().then(
      (chunk) => (chunk.done ? "ended" : "data"),
      () => "cut",
    ),
    Bun.sleep(2_000).then(() => "still open"),
  ]);
  await cutting;
  return outcome;
}

/** A fake sidecar: records what reached it, answers `/health`, never ends `/stream`. */
function fakeSidecar() {
  const seen: { path: string; headers: Headers }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch(request) {
      seen.push({ path: new URL(request.url).pathname, headers: request.headers });
      if (new URL(request.url).pathname === "/stream") return endlessStream();
      // Echoes every header it received: what reached the guest is visible to the caller.
      return Response.json({ status: "ok", headers: Object.fromEntries(request.headers) });
    },
  });
  servers.push(server);
  return { seen, origin: `http://127.0.0.1:${server.port}` };
}

/** A stateful fake engine: a started id maps to the fake sidecar until stopped. */
/** `keepStreams`: a stop leaves the daemon hop's streams open, so only the platform hop can cut them. */
function fakeEngine(sidecarOrigin: string, failStart?: Error, keepStreams = false) {
  const live = new Set<string>();
  const streams = new Map<string, AbortController>();
  const calls: string[] = [];
  const engine: SandboxEngine = {
    async startSandbox(s) {
      calls.push(`start ${s.id}`);
      if (failStart) throw failStart;
      if (live.has(s.id)) throw new SandboxExistsError(s.id);
      live.add(s.id);
    },
    async stopSandbox(id) {
      calls.push(`stop ${id}`);
      live.delete(id);
      if (keepStreams) return;
      streams.get(id)?.abort();
      streams.delete(id);
    },
    async listSandboxes() {
      return [...live];
    },
    async reapExited() {
      return 2;
    },
    controlUpstream(id) {
      if (!live.has(id)) return null;
      let controller = streams.get(id);
      if (!controller) {
        controller = new AbortController();
        streams.set(id, controller);
      }
      return { origin: sidecarOrigin, signal: controller.signal };
    },
  };
  return { engine, calls, live };
}

async function daemon(opts: { failStart?: Error; unix?: boolean; keepStreams?: boolean } = {}) {
  const sidecar = fakeSidecar();
  const fake = fakeEngine(sidecar.origin, opts.failStart, opts.keepStreams);
  const app = createRunnerApp({ engine: fake.engine, token: DAEMON_TOKEN, artifactsVersion: null });
  let url: string;
  if (opts.unix) {
    socketDir = await mkdtemp(join(tmpdir(), "fc-rsb-"));
    const socketPath = join(socketDir, "runner.sock");
    servers.push(Bun.serve({ unix: socketPath, fetch: app.fetch }));
    url = `unix://${socketPath}`;
  } else {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: app.fetch });
    servers.push(server);
    url = `http://127.0.0.1:${server.port}`;
  }
  process.env.FIRECRACKER_RUNNER_URL = url;
  process.env.FIRECRACKER_RUNNER_TOKEN = DAEMON_TOKEN;
  _resetRemoteEnvCacheForTesting();
  const backend = new RemoteFirecrackerSandboxBackend({ appVersion: "dev" });
  backends.push(backend);
  return { backend, sidecar, ...fake };
}

const sidecarGet = (url: string) =>
  fetch(url, { headers: { "x-appstrate-sidecar-auth": SIDECAR_TOKEN } });

describe("sandbox lifecycle", () => {
  for (const unix of [false, true]) {
    it(`starts a sandbox whose control URL reaches its sidecar through the daemon (${unix ? "unix socket" : "tcp"})`, async () => {
      const { backend, sidecar, calls } = await daemon({ unix });
      await backend.initialize();
      const handle = await backend.startSandbox(spec("run_a"));
      expect(handle.id).toBe("run_a");
      expect(handle.controlUrl).toMatch(
        /^http:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9_-]{22}\/sandboxes\/run_a$/,
      );

      const res = await sidecarGet(`${handle.controlUrl}/health`);
      expect(res.status).toBe(200);
      expect(calls).toEqual(["start run_a"]);
      expect(sidecar.seen).toHaveLength(1);
      expect(sidecar.seen[0]!.path).toBe("/health");
      // The sidecar token rides end to end; the daemon token never reaches the guest.
      expect(sidecar.seen[0]!.headers.get("x-appstrate-sidecar-auth")).toBe(SIDECAR_TOKEN);
      expect(sidecar.seen[0]!.headers.has("authorization")).toBe(false);
    });
  }

  it("stops a sandbox twice and an unknown id without error; a stopped sandbox's control URL answers 404", async () => {
    const { backend, sidecar, calls } = await daemon();
    await backend.initialize();
    const handle = await backend.startSandbox(spec("run_a"));
    await backend.stopSandbox("run_a");
    await backend.stopSandbox("run_a");
    await backend.stopSandbox("never_started");
    expect(calls).toEqual(["start run_a", "stop run_a", "stop run_a", "stop never_started"]);
    expect((await sidecarGet(`${handle.controlUrl}/health`)).status).toBe(404);
    expect(sidecar.seen).toEqual([]);
  });

  it("removes a sandbox whose start failed on the daemon's side, and propagates a failure naming no host path", async () => {
    const { backend, calls, live } = await daemon({
      failStart: new Error("mkfs.ext4 /var/lib/appstrate-runner/run_a/config.img failed"),
    });
    await backend.initialize();
    const error = await backend.startSandbox(spec("run_a")).then(
      () => null,
      (err: Error) => err,
    );
    expect(error?.message).toMatch(/could not start sandbox run_a; its log names the cause/);
    expect(error?.message).not.toContain("/var/lib");
    expect(error?.message).not.toContain("mkfs");
    expect(calls).toEqual(["start run_a", "stop run_a"]);
    expect(live.size).toBe(0);
    // Nothing left to reach either.
    expect((await sidecarGet(`${forwarderBase(backend)}/sandboxes/run_a/health`)).status).toBe(404);
  });

  it("never stops a sandbox the daemon refused to start as a duplicate: another process owns it", async () => {
    const { backend, calls, live } = await daemon();
    // Started on the daemon by another platform process; this backend is fresh.
    live.add("run_a");
    await backend.initialize();
    await expect(backend.startSandbox(spec("run_a"))).rejects.toThrow(/already exists/);
    expect(calls).toEqual(["start run_a"]);
    expect([...live]).toEqual(["run_a"]);
    expect((await sidecarGet(`${forwarderBase(backend)}/sandboxes/run_a/health`)).status).toBe(404);
  });

  it("stops a sandbox whose start got no answer: it may have booted", async () => {
    const { backend } = await daemon();
    await backend.initialize();
    const calls: string[] = [];
    Reflect.set(backend, "fetchFn", async (input: string) => {
      calls.push(new URL(input).pathname);
      if (input.endsWith("/v1/sandboxes")) throw new Error("socket closed");
      return new Response(null, { status: 204 });
    });
    const error = await backend.startSandbox(spec("run_a")).then(
      () => null,
      (err: Error) => err,
    );
    expect(error?.message).toMatch(/did not answer/);
    expect(error?.message).not.toContain(process.env.FIRECRACKER_RUNNER_URL ?? "unset");
    expect(calls).toEqual(["/v1/sandboxes", "/v1/sandboxes/stop"]);
  });

  it("stops a sandbox whose stop overtook its start on the wire", async () => {
    const { backend, engine, calls, live } = await daemon();
    let release!: () => void;
    const held = new Promise<void>((resolveHeld) => {
      release = resolveHeld;
    });
    const start = engine.startSandbox.bind(engine);
    // The start reaches the daemon after the stop: the stop finds no
    // sandbox (a no-op), then the start runs it.
    engine.startSandbox = async (s) => {
      await held;
      await start(s);
    };
    await backend.initialize();
    const starting = backend.startSandbox(spec("run_a")).then(
      () => "started",
      (err: Error) => err.message,
    );
    await Bun.sleep(20);
    await backend.stopSandbox("run_a");
    expect(live.has("run_a")).toBe(false);
    release();
    expect(await starting).toMatch(/stopped while starting/);
    expect(calls).toEqual(["stop run_a", "start run_a", "stop run_a"]);
    expect(live.size).toBe(0);
  });

  it("refuses a duplicate start without stopping the live sandbox", async () => {
    const { backend, calls } = await daemon();
    await backend.initialize();
    await backend.startSandbox(spec("run_a"));
    await expect(backend.startSandbox(spec("run_a"))).rejects.toThrow(/already exists/);
    expect(calls).toEqual(["start run_a"]);
  });

  it("refuses to start before initialize()", async () => {
    const { backend, calls } = await daemon();
    await expect(backend.startSandbox(spec("run_a"))).rejects.toThrow(/not initialized/);
    expect(calls).toEqual([]);
  });

  it("lists every sandbox the daemon holds — another process's and one still starting — without initialize()", async () => {
    const { backend, engine, live } = await daemon();
    live.add("run_other");
    let release!: () => void;
    const held = new Promise<void>((resolveHeld) => {
      release = resolveHeld;
    });
    const start = engine.startSandbox.bind(engine);
    // The daemon's start is in flight: the id is held, the boot not done.
    engine.startSandbox = async (s) => {
      live.add(s.id);
      await held;
      await start(s).catch(() => {});
    };
    await backend.initialize();
    const starting = backend.startSandbox(spec("run_a"));
    while (!live.has("run_a")) await Bun.sleep(5);

    const fresh = new RemoteFirecrackerSandboxBackend({ appVersion: "dev" });
    backends.push(fresh);
    expect([...(await fresh.listSandboxes())].sort()).toEqual(["run_a", "run_other"]);
    release();
    await starting;
  });

  it("rejects rather than answering an empty list when the daemon does not answer or answers no list", async () => {
    const { backend } = await daemon();
    const answers: (() => Response)[] = [
      () => {
        throw new Error("connection refused");
      },
      () => Response.json({ error: "the runner failed", code: "runner_failed" }, { status: 500 }),
      () => Response.json({ sandboxes: "run_a" }),
      () => Response.json({ sandboxes: ["../etc"] }),
      () => new Response("not json"),
    ];
    for (const answer of answers) {
      Reflect.set(backend, "fetchFn", async () => answer());
      await expect(backend.listSandboxes()).rejects.toThrow(
        /did not answer|runner failed|unexpected response/,
      );
    }
  });

  it("asks the daemon with its bearer on a GET", async () => {
    const { backend } = await daemon();
    const seen: { url: string; method?: string; auth: string | null }[] = [];
    Reflect.set(backend, "fetchFn", async (url: string, init: RequestInit) => {
      seen.push({
        url: new URL(url).pathname,
        method: init.method,
        auth: new Headers(init.headers).get("authorization"),
      });
      return Response.json({ sandboxes: [] });
    });
    expect(await backend.listSandboxes()).toEqual([]);
    expect(seen).toEqual([{ url: "/v1/sandboxes", method: "GET", auth: `Bearer ${DAEMON_TOKEN}` }]);
  });

  /** A daemon stand-in: health reports `protocol`; every other route answers `status`. */
  function replacedDaemon(protocol: number, status: number) {
    const seen: string[] = [];
    const fetchFn = async (url: string) => {
      const path = new URL(url).pathname;
      seen.push(path);
      if (path === "/v1/health") {
        return Response.json({
          ok: true,
          adapter: "firecracker",
          protocol,
          initialized: true,
          platformReachable: true,
          guestPathVerified: null,
          artifactsVersion: null,
        });
      }
      return Response.json({ error: "not found" }, { status });
    };
    return { seen, fetchFn };
  }

  it("refuses at the handshake a daemon on another protocol, naming both versions and not its address", async () => {
    const { backend } = await daemon();
    Reflect.set(backend, "fetchFn", replacedDaemon(RUNNER_PROTOCOL_VERSION - 1, 404).fetchFn);
    const error = await backend.initialize().then(
      () => null,
      (err: Error) => err,
    );
    expect(error?.message).toContain(
      `daemon speaks protocol ${RUNNER_PROTOCOL_VERSION - 1}, platform expects ${RUNNER_PROTOCOL_VERSION}`,
    );
    expect(error?.message).not.toContain(process.env.FIRECRACKER_RUNNER_URL ?? "unset");
  });

  it("names the protocol mismatch when a daemon replaced under a running platform answers a known route 404 or 400", async () => {
    const { backend } = await daemon();
    for (const status of [404, 400]) {
      const older = replacedDaemon(RUNNER_PROTOCOL_VERSION - 1, status);
      Reflect.set(backend, "fetchFn", older.fetchFn);
      await expect(backend.listSandboxes()).rejects.toThrow(
        `daemon speaks protocol ${RUNNER_PROTOCOL_VERSION - 1}, platform expects ${RUNNER_PROTOCOL_VERSION}`,
      );
      expect(older.seen).toEqual(["/v1/sandboxes", "/v1/health"]);
    }
    // Same protocol: the route's own error, after one look at the version.
    const same = replacedDaemon(RUNNER_PROTOCOL_VERSION, 404);
    Reflect.set(backend, "fetchFn", same.fetchFn);
    await expect(backend.listSandboxes()).rejects.toThrow(/not found/);
    expect(same.seen).toEqual(["/v1/sandboxes", "/v1/health"]);
    // Neither a server failure nor the health route itself looks again.
    const failing = replacedDaemon(RUNNER_PROTOCOL_VERSION - 1, 500);
    Reflect.set(backend, "fetchFn", failing.fetchFn);
    await expect(backend.listSandboxes()).rejects.toThrow(/not found/);
    expect(failing.seen).toEqual(["/v1/sandboxes"]);
  });

  it("reaps only through the daemon and reports its count", async () => {
    const { backend } = await daemon();
    expect(await backend.cleanupOrphans()).toEqual({ sandboxes: 2, workspaces: 0 });
  });

  it("closes the control URLs on shutdown", async () => {
    const { backend } = await daemon();
    await backend.initialize();
    const handle = await backend.startSandbox(spec("run_a"));
    await backend.shutdown();
    await expect(sidecarGet(`${handle.controlUrl}/health`)).rejects.toThrow();
  });
});

/** The forwarder base (`http://127.0.0.1:<port>/<instance key>`) of an initialized backend. */
function forwarderBase(backend: RemoteFirecrackerSandboxBackend): string {
  const forwarder = Reflect.get(backend, "forwarder") as { base: string } | undefined;
  if (!forwarder) throw new Error("backend has no forwarder");
  return forwarder.base;
}

/** Send one raw request line to the listener of `base`, return the response's status line. */
function raw(base: string, line: string): Promise<string> {
  const { hostname, port } = new URL(base);
  return new Promise((resolve) => {
    const socket = connect(Number(port), hostname, () =>
      socket.write(`${line}\r\nHost: x\r\nConnection: close\r\n\r\n`),
    );
    let out = "";
    socket.on("data", (chunk) => {
      out += chunk.toString();
    });
    socket.on("end", () => resolve(out.split("\r\n")[0] ?? ""));
    socket.on("error", () => resolve(out.split("\r\n")[0] ?? ""));
  });
}

describe("control forwarder", () => {
  it("listens on loopback only", async () => {
    const { backend } = await daemon();
    await backend.initialize();
    const base = new URL(forwarderBase(backend));
    expect(base.hostname).toBe("127.0.0.1");
    // Any non-loopback address of this machine is refused at connect.
    const external = Object.values(networkInterfaces())
      .flat()
      .find((address) => address && address.family === "IPv4" && !address.internal);
    if (external) {
      const status = await raw(`http://${external.address}:${base.port}`, "GET / HTTP/1.1");
      expect(status).toBe("");
    }
  });

  it("serves only its own sandboxes and the sidecar paths below them, refusing the relay's path tricks", async () => {
    const { backend, sidecar } = await daemon();
    await backend.initialize();
    await backend.startSandbox(spec("run_a"));
    const base = forwarderBase(backend);
    const key = new URL(base).pathname;

    // Another id, another prefix, an escape out of the sandbox, encoded separators.
    for (const [target, status] of [
      [`${key}/sandboxes/run_b/health`, "404"],
      ["/v1/health", "404"],
      ["/sandboxes/run_a/health", "404"],
      [`${key}/sandboxes/run_a/../../v1/health`, "404"],
      [`${key}/sandboxes/run_a//health`, "400"],
      [`${key}/sandboxes/run_a/a%2F..%2F..%2Fx`, "400"],
      // Resolved to the sandbox `x`, which does not run.
      [`${key}/sandboxes/run_a/%2e%2e/x`, "404"],
      [`${key}/sandboxes/run_a/a%5Cb`, "400"],
      [`${key}/sandboxes/run_a/a%00b`, "400"],
      [`${key}/sandboxes/..%2Frun_a/health`, "400"],
    ] as const) {
      expect(`${target} ${await raw(base, `GET ${target} HTTP/1.1`)}`).toContain(
        ` HTTP/1.1 ${status}`,
      );
    }
    expect(await raw(base, `TRACE ${key}/sandboxes/run_a/health HTTP/1.1`)).toContain("405");
    expect(await raw(base, "CONNECT 127.0.0.1:22 HTTP/1.1")).not.toContain("200");
    // An absolute-form target names no upstream: the path is taken, the authority ignored.
    expect(
      await raw(base, `GET http://169.254.169.254${key}/sandboxes/run_a/health HTTP/1.1`),
    ).toContain("200");
    // Bun's server resolves `.` segments before the handler sees the path;
    // what is left of this one stays inside the sandbox.
    expect(await raw(base, `GET ${key}/sandboxes/run_a/./health HTTP/1.1`)).toContain("200");
    expect(sidecar.seen.map((s) => s.path)).toEqual(["/health", "/health"]);
  });

  it("reaches no sandbox this backend did not start, even one the daemon runs", async () => {
    const { backend, sidecar, live } = await daemon();
    await backend.initialize();
    await backend.startSandbox(spec("run_a"));
    // Started on the daemon by another platform process.
    live.add("run_other");
    const res = await sidecarGet(`${forwarderBase(backend)}/sandboxes/run_other/health`);
    expect(res.status).toBe(404);
    expect(sidecar.seen).toEqual([]);
  });

  it("refuses a WebSocket upgrade", async () => {
    const { backend, sidecar } = await daemon();
    await backend.initialize();
    const handle = await backend.startSandbox(spec("run_a"));
    const res = await fetch(`${handle.controlUrl}/mcp`, {
      headers: { connection: "Upgrade", upgrade: "websocket" },
    });
    expect(res.status).toBe(400);
    expect(sidecar.seen).toEqual([]);
  });

  it("adds the daemon bearer on the daemon hop only: the caller's own is dropped, and no answer carries it", async () => {
    const { backend } = await daemon();
    await backend.initialize();
    const handle = await backend.startSandbox(spec("run_a"));
    const res = await fetch(`${handle.controlUrl}/health`, {
      headers: { authorization: "Bearer caller-chosen", [SIDECAR_AUTH_HEADER]: SIDECAR_TOKEN },
    });
    // The real daemon accepted the call: it saw its own bearer, not the caller's.
    expect(res.status).toBe(200);
    const body = await res.text();
    const echoed = (JSON.parse(body) as { headers: Record<string, string> }).headers;
    expect(echoed.authorization).toBeUndefined();
    expect(body).not.toContain("caller-chosen");
    expect(body).not.toContain(DAEMON_TOKEN);
    for (const [, value] of res.headers) expect(value).not.toContain(DAEMON_TOKEN);
  });

  it("names neither token in its refusals, its unreachable-daemon answer or its log", async () => {
    const warnings: string[] = [];
    process.env.FIRECRACKER_RUNNER_URL = "http://127.0.0.1:1";
    process.env.FIRECRACKER_RUNNER_TOKEN = DAEMON_TOKEN;
    _resetRemoteEnvCacheForTesting();
    const handler = createControlForwarderHandler({
      daemon: { origin: "http://127.0.0.1:1", token: DAEMON_TOKEN },
      liveSignal: (id) => (id === "run_a" ? new AbortController().signal : null),
      instanceKey: "k",
      warn: (message, data) => warnings.push(`${message} ${JSON.stringify(data)}`),
    });
    const headers = { [SIDECAR_AUTH_HEADER]: SIDECAR_TOKEN };
    const answers = [
      await handler(new Request("http://127.0.0.1/k/sandboxes/run_a/health", { headers })),
      await handler(new Request("http://127.0.0.1/k/sandboxes/run_b/health", { headers })),
      await handler(new Request("http://127.0.0.1/k/sandboxes/run_a/a%2Fb", { headers })),
      await handler(new Request("http://127.0.0.1/other/sandboxes/run_a/health", { headers })),
    ];
    expect(answers.map((res) => res.status)).toEqual([502, 404, 400, 404]);
    for (const res of answers) {
      const text = `${await res.text()} ${JSON.stringify([...res.headers])}`;
      expect(text).not.toContain(DAEMON_TOKEN);
      expect(text).not.toContain(SIDECAR_TOKEN);
    }
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).not.toContain(DAEMON_TOKEN);
    expect(warnings[0]).not.toContain(SIDECAR_TOKEN);
  });
});

describe("a platform restart", () => {
  it("stops, from a new backend, a sandbox the previous one started — before and after initialize()", async () => {
    const { backend: previous, calls, live } = await daemon();
    await previous.initialize();
    await previous.startSandbox(spec("run_a"));
    await previous.startSandbox(spec("run_b"));
    // The process ends without stopping its sandboxes.
    await previous.shutdown();
    expect([...live].sort()).toEqual(["run_a", "run_b"]);

    // The orphan pass may run before the runtime's first initialize().
    const next = new RemoteFirecrackerSandboxBackend({ appVersion: "dev" });
    backends.push(next);
    await next.stopSandbox("run_a");
    await next.initialize();
    await next.stopSandbox("run_b");
    expect(calls).toEqual(["start run_a", "start run_b", "stop run_a", "stop run_b"]);
    expect(live.size).toBe(0);
  });

  it("fails closed on a control URL from a previous forwarder: refused at a closed port, 404 at a new forwarder", async () => {
    const { backend: previous } = await daemon();
    await previous.initialize();
    const stale = (await previous.startSandbox(spec("run_a"))).controlUrl;
    await previous.shutdown();
    await expect(sidecarGet(`${stale}/health`)).rejects.toThrow();

    // A new forwarder serving the same sandbox id, reached with the old URL's path.
    const next = new RemoteFirecrackerSandboxBackend({ appVersion: "dev" });
    backends.push(next);
    await next.initialize();
    await next.stopSandbox("run_a");
    const fresh = await next.startSandbox(spec("run_a"));
    const stalePath = new URL(stale).pathname;
    const res = await sidecarGet(`${new URL(fresh.controlUrl).origin}${stalePath}/health`);
    expect(res.status).toBe(404);
    expect((await sidecarGet(`${fresh.controlUrl}/health`)).status).toBe(200);
  });

  it("refuses, at the handler, a control URL minted under another instance key on the same port", async () => {
    let reached = 0;
    const handler = createControlForwarderHandler({
      daemon: { origin: "http://127.0.0.1:1", token: DAEMON_TOKEN },
      liveSignal: () => new AbortController().signal,
      instanceKey: "current",
      fetchFn: async () => {
        reached++;
        return new Response("ok");
      },
    });
    const res = await handler(new Request("http://127.0.0.1:5555/previous/sandboxes/run_a/health"));
    expect(res.status).toBe(404);
    expect(reached).toBe(0);
  });
});

describe("handshake", () => {
  function healthOnly(body: Record<string, unknown>) {
    process.env.FIRECRACKER_RUNNER_URL = "http://127.0.0.1:1";
    process.env.FIRECRACKER_RUNNER_TOKEN = DAEMON_TOKEN;
    _resetRemoteEnvCacheForTesting();
    return async () =>
      Response.json({
        ok: true,
        adapter: "firecracker",
        protocol: RUNNER_PROTOCOL_VERSION,
        initialized: true,
        platformReachable: true,
        guestPathVerified: true,
        artifactsVersion: null,
        ...body,
      });
  }

  it("refuses a daemon on another protocol, naming both", async () => {
    const backend = new RemoteFirecrackerSandboxBackend({
      fetchFn: healthOnly({ protocol: RUNNER_PROTOCOL_VERSION - 1 }),
      appVersion: "dev",
    });
    backends.push(backend);
    await expect(backend.initialize()).rejects.toThrow(
      new RegExp(
        `protocol ${RUNNER_PROTOCOL_VERSION - 1}, platform expects ${RUNNER_PROTOCOL_VERSION}`,
      ),
    );
  });

  it("refuses guest artifacts from another release, naming the fix", async () => {
    const backend = new RemoteFirecrackerSandboxBackend({
      fetchFn: healthOnly({ artifactsVersion: "v1.4.0" }),
      appVersion: "v1.5.0",
    });
    backends.push(backend);
    await expect(backend.initialize()).rejects.toThrow(/FIRECRACKER_ARTIFACTS_VERSION=v1\.5\.0/);
  });

  it("accepts the same release, and a platform that is no release at all", async () => {
    for (const appVersion of ["v1.5.0", "dev"]) {
      const backend = new RemoteFirecrackerSandboxBackend({
        fetchFn: healthOnly({ artifactsVersion: "v1.5.0" }),
        appVersion,
      });
      backends.push(backend);
      await backend.initialize();
    }
  });

  it("refuses a daemon whose engine is not initialized", async () => {
    const backend = new RemoteFirecrackerSandboxBackend({
      fetchFn: healthOnly({ initialized: false }),
      appVersion: "dev",
    });
    backends.push(backend);
    await expect(backend.initialize()).rejects.toThrow(/failed to initialize/);
  });

  it("names the daemon's variable, never its address or its token, when it is unreachable", async () => {
    process.env.FIRECRACKER_RUNNER_URL = "http://127.0.0.1:1";
    process.env.FIRECRACKER_RUNNER_TOKEN = DAEMON_TOKEN;
    _resetRemoteEnvCacheForTesting();
    const backend = new RemoteFirecrackerSandboxBackend({ appVersion: "dev" });
    backends.push(backend);
    const error = await backend.initialize().then(
      () => null,
      (err: Error) => err,
    );
    expect(error?.message).toContain("FIRECRACKER_RUNNER_URL");
    expect(error?.message).not.toContain("127.0.0.1:1");
    expect(error?.message).not.toContain(DAEMON_TOKEN);
  });
});

describe("open streams when their sandbox stops", () => {
  it("are cut by the platform's stop at its own hop, whatever the daemon does", async () => {
    const { backend } = await daemon({ keepStreams: true });
    await backend.initialize();
    const handle = await backend.startSandbox(spec("run_a"));
    const res = await sidecarGet(`${handle.controlUrl}/stream`);
    expect(res.status).toBe(200);
    expect(await cutAfterFirstChunk(res, () => backend.stopSandbox("run_a"))).toBe("cut");
  });

  it("are cut at the forwarder hop by the sandbox's signal alone", async () => {
    const daemonServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      fetch: () => endlessStream(),
    });
    servers.push(daemonServer);
    const streams = new AbortController();
    const handler = createControlForwarderHandler({
      daemon: { origin: `http://127.0.0.1:${daemonServer.port}`, token: DAEMON_TOKEN },
      liveSignal: (id) => (id === "run_a" ? streams.signal : null),
      instanceKey: "k",
    });
    const forwarder = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: handler });
    servers.push(forwarder);
    const res = await fetch(`http://127.0.0.1:${forwarder.port}/k/sandboxes/run_a/stream`);
    expect(await cutAfterFirstChunk(res, () => streams.abort())).toBe("cut");
  });

  it("are cut at the daemon hop by the engine's signal alone (lifetime kill, reaper, shutdown)", async () => {
    const guest = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      fetch: () => endlessStream(),
    });
    servers.push(guest);
    const streams = new AbortController();
    const app = createRunnerApp({
      engine: {
        startSandbox: async () => {},
        stopSandbox: async () => {},
        listSandboxes: async () => ["run_a"],
        reapExited: async () => 0,
        controlUpstream: (id) =>
          id === "run_a"
            ? { origin: `http://127.0.0.1:${guest.port}`, signal: streams.signal }
            : null,
      },
      token: DAEMON_TOKEN,
      artifactsVersion: null,
    });
    const daemonServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      fetch: app.fetch,
    });
    servers.push(daemonServer);
    const res = await fetch(
      `http://127.0.0.1:${daemonServer.port}/v1/sandboxes/run_a/control/stream`,
      {
        headers: { authorization: `Bearer ${DAEMON_TOKEN}` },
      },
    );
    expect(res.status).toBe(200);
    expect(await cutAfterFirstChunk(res, () => streams.abort())).toBe("cut");
  });
});
