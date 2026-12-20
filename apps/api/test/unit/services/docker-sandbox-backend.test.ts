// SPDX-License-Identifier: Apache-2.0

/**
 * The Docker sandbox backend against a stubbed Docker Engine: what it asks the
 * engine to create, how it derives the control URL for each placement of the
 * platform, and how it tears a sandbox down. The engine answers are faked at
 * the HTTP boundary `services/docker.ts` uses (global `fetch`), as in
 * `docker-orphan-sweep.test.ts`; `docker-sandbox-backend.test.ts` under
 * `test/integration/services` runs the same backend against a real engine.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { hostname } from "node:os";
import type { SandboxStartSpec } from "@appstrate/core/platform-types";
import { _resetCacheForTesting, getEnv } from "@appstrate/env";
import { DockerSandboxBackend } from "../../../src/services/orchestrator/docker-sandbox-backend.ts";
import type { ConfinementProbeEngine } from "../../../src/services/orchestrator/engine-confinement-probe.ts";
import {
  EMPTY_ROOTFS_IMAGE,
  _resetPlatformNetworkCacheForTesting,
} from "../../../src/services/docker.ts";
import { logger } from "../../../src/lib/logger.ts";

interface CreatedContainer {
  name: string;
  id: string;
  body: {
    Image: string;
    Entrypoint?: string[];
    Env: string[];
    ExposedPorts?: Record<string, unknown>;
    User?: string;
    NetworkDisabled?: boolean;
    HostConfig: {
      NetworkMode?: string;
      Binds?: string[];
      PortBindings?: Record<string, Array<{ HostIp: string; HostPort: string }>>;
      CapDrop?: string[];
      ReadonlyRootfs?: boolean;
    };
    Labels: Record<string, string>;
  };
  state: "created" | "running" | "exited";
  /** Creation time, epoch seconds. */
  created: number;
  /** What the archives wrote in its volume, by path, as a `HEAD` states it. */
  files?: Map<string, { mode: number; size: number; linkTarget: string }>;
  /** Its filesystem changes, as `GET /containers/{id}/changes` lists them. */
  changes?: string[];
}

interface Engine {
  platformInContainer: boolean;
  /** Host bindings reported for the sidecar's control port once started. */
  controlPortBindings: Array<{ HostIp: string; HostPort: string }>;
  containers: CreatedContainer[];
  networks: Set<string>;
  /** Labels of every network created, by name. */
  networkLabels: Map<string, Record<string, string>>;
  /** Networks whose removal the engine refuses (500). */
  stuckNetworks: Set<string>;
  /** Sandbox ids whose container stop never answers. */
  hangingStops: Set<string>;
  /** Whether a filtered network listing never answers. */
  hangListing: boolean;
  volumes: Set<string>;
  calls: string[];
  connects: Array<{ network: string; container: string; aliases?: string[] }>;
  /** `DriverOpts` of every volume created, by name. */
  volumeDriverOpts: Map<string, Record<string, string>>;
  /** Whether the engine has the holders' empty image. */
  hasEmptyImage: boolean;
  /** Bodies of the image imports the engine received, in order. */
  imports: Array<{ contentType: string | null; bytes: Uint8Array }>;
  /**
   * What the engine does with an archive entry through a link planted in a volume: writes it at
   * the link's target resolved against the volume (29.7.1 and newer), follows it out of the
   * volume (older), or refuses it (29.7.0).
   */
  archiveWrite: "confined" | "escapes" | "refused";
  /** The release `GET /version` reports. */
  version: string;
}

const realFetch = globalThis.fetch;
let engine: Engine;

function labelsOf(network: string): Record<string, string> {
  return engine.networkLabels.get(network) ?? {};
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function stubEngine(): void {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    const method = init?.method ?? "GET";
    const path = decodeURIComponent(url.pathname);
    engine.calls.push(`${method} ${path}`);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;

    if (method === "POST" && path === "/images/create" && url.searchParams.has("fromSrc")) {
      const ref = `${url.searchParams.get("repo")}:${url.searchParams.get("tag")}`;
      if (url.searchParams.get("fromSrc") !== "-" || ref !== EMPTY_ROOTFS_IMAGE) {
        throw new Error(`unexpected import: ${url.search}`);
      }
      engine.imports.push({
        contentType: new Headers(init?.headers).get("Content-Type"),
        bytes: new Uint8Array(init!.body as Uint8Array),
      });
      // An import takes a moment: concurrent starts all miss the image first.
      await Bun.sleep(20);
      engine.hasEmptyImage = true;
      return json({ status: "sha256:empty" });
    }
    if (method === "GET" && path === `/images/${EMPTY_ROOTFS_IMAGE}/json`) {
      if (!engine.hasEmptyImage) return json({ message: "No such image" }, 404);
      return json({ Config: { Labels: {} } });
    }
    if (path.startsWith("/images/")) return json({ Config: { Labels: {} } });

    if (method === "GET" && path === "/version") return json({ Version: engine.version });

    if (method === "GET" && path === `/containers/${hostname()}/json`) {
      if (!engine.platformInContainer) return new Response("no such container", { status: 404 });
      return json({
        Config: { Hostname: "platform" },
        NetworkSettings: {
          Networks: { appstrate_default: { NetworkID: "net-platform", Aliases: ["appstrate"] } },
        },
      });
    }

    if (method === "POST" && path === "/networks/create") {
      engine.networks.add(body.Name);
      engine.networkLabels.set(body.Name, body.Labels ?? {});
      return json({ Id: `id-${body.Name}` }, 201);
    }
    if (method === "GET" && path === "/networks/appstrate-egress") {
      return json({ Id: "id-appstrate-egress" });
    }
    const connect = path.match(/^\/networks\/([^/]+)\/connect$/);
    if (method === "POST" && connect) {
      engine.connects.push({
        network: connect[1]!,
        container: body.Container,
        aliases: body.EndpointConfig?.Aliases,
      });
      return new Response(null, { status: 200 });
    }
    if (method === "GET" && path === "/networks") {
      const filters = url.searchParams.get("filters");
      if (filters && engine.hangListing) await new Promise(() => {});
      const wanted = filters ? (JSON.parse(filters) as { label: string[] }).label : [];
      return json(
        [...engine.networks]
          .map((name) => ({ Id: `id-${name}`, Name: name, Labels: labelsOf(name) }))
          .filter((n) =>
            wanted.every((entry) => {
              const [k, v] = entry.split("=");
              return v === undefined ? k! in n.Labels : n.Labels[k!] === v;
            }),
          ),
      );
    }
    const network = path.match(/^\/networks\/([^/]+)$/);
    if (method === "DELETE" && network) {
      const name = network[1]!.replace(/^id-/, "");
      // The engine refuses a network a running container is attached to.
      const attached = engine.containers.some(
        (c) => c.state === "running" && `appstrate-exec-${c.body.Labels["appstrate.run"]}` === name,
      );
      if (attached) return new Response("network has active endpoints", { status: 403 });
      if (engine.stuckNetworks.has(name)) return new Response("engine error", { status: 500 });
      if (!engine.networks.delete(name)) return new Response("not found", { status: 404 });
      return new Response(null, { status: 204 });
    }

    if (method === "POST" && path === "/volumes/create") {
      engine.volumes.add(body.Name);
      engine.volumeDriverOpts.set(body.Name, body.DriverOpts);
      return json({ Name: body.Name }, 201);
    }
    if (method === "GET" && path === "/volumes") {
      return json({ Volumes: [...engine.volumes].map((Name) => ({ Name })) });
    }
    const volume = path.match(/^\/volumes\/([^/]+)$/);
    if (method === "DELETE" && volume) {
      // The engine refuses a volume any container still mounts.
      const mounted = engine.containers.some((c) =>
        (c.body.HostConfig.Binds ?? []).some((b) => b.startsWith(`${volume[1]}:`)),
      );
      if (mounted) return new Response("volume is in use", { status: 409 });
      if (!engine.volumes.delete(volume[1]!)) return new Response("not found", { status: 404 });
      return new Response(null, { status: 204 });
    }

    if (method === "POST" && path === "/containers/create") {
      if (body.Image === EMPTY_ROOTFS_IMAGE && !engine.hasEmptyImage) {
        return json({ message: `No such image: ${EMPTY_ROOTFS_IMAGE}` }, 404);
      }
      const name = url.searchParams.get("name");
      // An unnamed container (the disk path's ownership init) is not served.
      if (name === null) return json({ message: "unnamed containers are not served" }, 500);
      const created: CreatedContainer = {
        name,
        id: `id-${name}`,
        body,
        state: "created",
        created: Math.floor(Date.now() / 1000),
      };
      engine.containers.push(created);
      return json({ Id: created.id }, 201);
    }
    if (method === "GET" && path === "/containers/json") {
      const wanted = (JSON.parse(url.searchParams.get("filters")!) as { label: string[] }).label;
      const all = url.searchParams.get("all") === "true";
      return json(
        engine.containers
          .filter((c) => all || c.state === "running")
          .filter((c) =>
            wanted.every((entry) => {
              const [k, v] = entry.split("=");
              return c.body.Labels[k!] === v;
            }),
          )
          .map((c) => ({ Id: c.id, State: c.state, Created: c.created, Labels: c.body.Labels })),
      );
    }
    const container = path.match(/^\/containers\/([^/]+)(\/[a-z]+)?$/);
    if (container) {
      const found = engine.containers.find((c) => c.id === container[1]);
      if (!found) return new Response("no such container", { status: 404 });
      const action = container[2];
      if (method === "POST" && action === "/start") {
        found.state = "running";
        return new Response(null, { status: 204 });
      }
      if (method === "POST" && action === "/stop") {
        if (engine.hangingStops.has(found.body.Labels["appstrate.run"]!)) {
          await new Promise(() => {});
        }
        found.state = "exited";
        return new Response(null, { status: 204 });
      }
      if (method === "GET" && action === "/json") {
        return json({
          NetworkSettings: {
            Ports: { "8080/tcp": engine.controlPortBindings },
          },
        });
      }
      if (method === "DELETE") {
        engine.containers = engine.containers.filter((c) => c !== found);
        return new Response(null, { status: 204 });
      }
      // The engine probe's archives: one symbolic link, then one file through it.
      if (method === "PUT" && action === "/archive") {
        const typeflag = String.fromCharCode(new Uint8Array(init!.body as Uint8Array)[156]!);
        found.files ??= new Map();
        if (typeflag === "2") {
          found.files.set("/workspace/appstrate-engine-probe", {
            mode: 134218239,
            size: 1,
            linkTarget: "/",
          });
        } else if (engine.archiveWrite === "refused") {
          return json(
            { message: "openat appstrate-engine-probe/x: path escapes from parent" },
            500,
          );
        } else if (engine.archiveWrite === "escapes") {
          found.changes = [...(found.changes ?? []), "/appstrate-engine-probe.txt"];
        } else {
          found.files.set("/workspace/appstrate-engine-probe.txt", {
            mode: 0o644,
            size: 6,
            linkTarget: "",
          });
        }
        found.changes = [...new Set([...(found.changes ?? []), "/workspace"])];
        return new Response(null, { status: 200 });
      }
      if (method === "HEAD" && action === "/archive") {
        const entry = found.files?.get(url.searchParams.get("path")!);
        if (!entry) return new Response(null, { status: 404 });
        const stat = btoa(JSON.stringify({ name: "x", mtime: "1970-01-01T00:00:00Z", ...entry }));
        return new Response(null, { headers: { "X-Docker-Container-Path-Stat": stat } });
      }
      if (method === "GET" && action === "/changes") {
        return json(found.changes?.map((Path) => ({ Path, Kind: 1 })) ?? null);
      }
    }
    throw new Error(`unstubbed Docker call: ${method} ${path}`);
  }) as typeof fetch;
}

function spec(overrides: Partial<SandboxStartSpec> = {}): SandboxStartSpec {
  return {
    id: "run_0b7d6a52-3c3e-4a43-9d4f-1d3c0e4d2f10",
    sidecar: {
      runToken: "run-token-value",
      sidecarAuthToken: "sidecar-token-value",
      integrations: [],
    },
    workspace: false,
    resources: null,
    maxLifetimeSeconds: 3600,
    ...overrides,
  };
}

function sidecarOf(id: string): CreatedContainer {
  const sidecar = engine.containers.find((c) => c.name === `appstrate-sidecar-${id}`);
  if (!sidecar) throw new Error("no sidecar was created");
  return sidecar;
}

function envOf(container: CreatedContainer): Record<string, string> {
  return Object.fromEntries(
    container.body.Env.map((entry) => {
      const at = entry.indexOf("=");
      return [entry.slice(0, at), entry.slice(at + 1)];
    }),
  );
}

/**
 * Probe calls that find the engine confining, or fail with `failure()` when it
 * returns an error: the probe's own requests to the stub are read in the
 * describe block about it, not in every start.
 */
function fakeProbe(failure: () => Error | null = () => null): ConfinementProbeEngine {
  const step = async <T>(answer: T): Promise<T> => {
    const error = failure();
    if (error) throw error;
    return answer;
  };
  return {
    readVersion: () => step("29.10.2"),
    createVolume: () => step(undefined),
    createHolder: () => step("probe-holder"),
    putArchive: () => step(undefined),
    statPath: (_id, path) =>
      step(
        path.endsWith(".txt")
          ? { name: "f", size: 6, mode: 0o644, linkTarget: "", kind: "file" as const }
          : { name: "l", size: 1, mode: 134218239, linkTarget: "/", kind: "symlink" as const },
      ),
    listChanges: () => step(["/workspace"]),
    removeContainer: async () => {},
    removeVolume: async () => {},
  };
}

/**
 * A backend as boot leaves it: through `initialize()`, its engine found
 * confining, the expiry passes stopped, and the engine's call log cleared so a
 * test reads only its own calls.
 */
async function initializedBackend(
  options: ConstructorParameters<typeof DockerSandboxBackend>[0] = {},
): Promise<DockerSandboxBackend> {
  const backend = new DockerSandboxBackend({ ...options, probeEngine: fakeProbe() });
  await backend.initialize();
  await backend.shutdown();
  engine.calls = [];
  return backend;
}

beforeEach(() => {
  engine = {
    platformInContainer: false,
    controlPortBindings: [{ HostIp: "127.0.0.1", HostPort: "49153" }],
    containers: [],
    networks: new Set(),
    networkLabels: new Map(),
    stuckNetworks: new Set(),
    hangingStops: new Set(),
    hangListing: false,
    volumes: new Set(),
    calls: [],
    connects: [],
    volumeDriverOpts: new Map(),
    hasEmptyImage: true,
    imports: [],
    archiveWrite: "confined",
    version: "29.10.2",
  };
  _resetPlatformNetworkCacheForTesting();
  stubEngine();
});

afterEach(() => {
  globalThis.fetch = realFetch;
  _resetPlatformNetworkCacheForTesting();
});

describe("DockerSandboxBackend.startSandbox — platform on the host", () => {
  it("publishes the control port on 127.0.0.1 only and returns that URL", async () => {
    const backend = await initializedBackend();
    const handle = await backend.startSandbox(spec());

    expect(handle.controlUrl).toBe("http://127.0.0.1:49153");
    const sidecar = sidecarOf(handle.id);
    expect(sidecar.body.ExposedPorts).toEqual({ "8080/tcp": {} });
    expect(sidecar.body.HostConfig.PortBindings).toEqual({
      "8080/tcp": [{ HostIp: "127.0.0.1", HostPort: "" }],
    });
    expect(sidecar.state).toBe("running");
  });

  it("fails the start when the engine reports no published port, and leaves nothing", async () => {
    engine.controlPortBindings = [];
    const backend = await initializedBackend();

    await expect(backend.startSandbox(spec({ workspace: true }))).rejects.toThrow(
      /no port published on 127\.0\.0\.1 for the sidecar's control port 8080\/tcp/,
    );
    expect(engine.containers).toEqual([]);
    expect([...engine.networks]).toEqual([]);
    expect([...engine.volumes]).toEqual([]);
  });

  it("fails the start when the engine reports a binding off the loopback interface", async () => {
    engine.controlPortBindings = [{ HostIp: "0.0.0.0", HostPort: "49153" }];
    const backend = await initializedBackend();

    await expect(backend.startSandbox(spec())).rejects.toThrow(/no port published on 127\.0\.0\.1/);
    expect(engine.containers).toEqual([]);
  });

  it("fails the start when a second binding sits beside the loopback one", async () => {
    engine.controlPortBindings = [
      { HostIp: "127.0.0.1", HostPort: "49153" },
      { HostIp: "0.0.0.0", HostPort: "49153" },
    ];
    const backend = await initializedBackend();

    await expect(backend.startSandbox(spec())).rejects.toThrow(/no port published on 127\.0\.0\.1/);
    expect(engine.containers).toEqual([]);
  });
});

describe("DockerSandboxBackend.startSandbox — platform in a container", () => {
  it("publishes nothing and returns the sidecar's name on the platform network", async () => {
    engine.platformInContainer = true;
    const backend = await initializedBackend();
    const handle = await backend.startSandbox(spec());

    expect(handle.controlUrl).toBe(`http://appstrate-sidecar-${handle.id}:8080`);
    const sidecar = sidecarOf(handle.id);
    expect(sidecar.body.ExposedPorts).toBeUndefined();
    expect(sidecar.body.HostConfig.PortBindings).toBeUndefined();
    expect(engine.connects.map((c) => c.network).sort()).toEqual([
      `id-appstrate-exec-${handle.id}`,
      "net-platform",
    ]);
    // Never asked the engine which host port it chose.
    expect(engine.calls).not.toContain(`GET /containers/${sidecar.id}/json`);
  });
});

describe("DockerSandboxBackend.startSandbox — the sandbox's parts", () => {
  it("without a workspace: a run network and a sidecar, no volume, no holder, no socket", async () => {
    const backend = await initializedBackend();
    const handle = await backend.startSandbox(spec());

    expect([...engine.networks]).toEqual([`appstrate-exec-${handle.id}`]);
    expect([...engine.volumes]).toEqual([]);
    expect(engine.containers.map((c) => c.name)).toEqual([`appstrate-sidecar-${handle.id}`]);
    const sidecar = sidecarOf(handle.id);
    const env = envOf(sidecar);
    expect(env.RUN_ID).toBe(handle.id);
    expect(env.RUNNER_IMAGE_PI).toBe(getEnv().RUNNER_IMAGE_PI);
    expect(env.WORKSPACE_HANDLE_JSON).toBeUndefined();
    expect(env.SIDECAR_WORKSPACE_JSON).toBeUndefined();
    expect(sidecar.body.HostConfig.Binds).toBeUndefined();
    expect(sidecar.body.Image).toBe(getEnv().SIDECAR_IMAGE);
  });

  it("with a workspace: a holder that mounts only the volume, with no secret, socket or network", async () => {
    const backend = await initializedBackend();
    const handle = await backend.startSandbox(spec({ workspace: true }));
    const volume = `appstrate-ws-${handle.id}`;

    expect([...engine.volumes]).toEqual([volume]);
    const holder = engine.containers.find(
      (c) => c.name === `appstrate-workspace-holder-${handle.id}`,
    )!;
    expect(holder.state).toBe("created");
    expect(holder.body.Image).toBe(EMPTY_ROOTFS_IMAGE);
    expect(holder.body.Image).not.toBe(getEnv().WORKSPACE_INIT_IMAGE);
    expect(holder.body.Entrypoint).toEqual(["/appstrate-holder-never-started"]);
    expect(holder.body.Env).toEqual([]);
    expect(holder.body.NetworkDisabled).toBe(true);
    expect(holder.body.HostConfig.NetworkMode).toBe("none");
    expect(holder.body.HostConfig.Binds).toEqual([`${volume}:/workspace`]);
    expect(holder.body.HostConfig.CapDrop).toEqual(["ALL"]);
    expect(holder.body.HostConfig.ReadonlyRootfs).toBe(true);
    expect(holder.body.Labels).toMatchObject({
      "appstrate.run": handle.id,
      "appstrate.managed": "true",
      "appstrate.adapter": "workspace-holder",
    });
    expect(engine.connects.some((c) => c.container === holder.id)).toBe(false);

    const sidecar = sidecarOf(handle.id);
    const env = envOf(sidecar);
    expect(JSON.parse(env.SIDECAR_WORKSPACE_JSON!)).toEqual({
      kind: "docker-archive",
      container: holder.id,
      volume,
      root: "/workspace",
    });
    expect(JSON.parse(env.WORKSPACE_HANDLE_JSON!)).toEqual({ kind: "volume", name: volume });
    // The sidecar reaches the archive API through the engine socket; its own
    // mount of the volume is read-only and only keeps the volume mounted.
    expect(sidecar.body.HostConfig.Binds).toEqual([
      "/var/run/docker.sock:/var/run/docker.sock",
      `${volume}:/.appstrate-workspace-pin:ro,nocopy`,
    ]);
    // Nothing tells the sidecar where that mount is.
    expect(sidecar.body.Env.some((entry) => entry.includes("appstrate-workspace-pin"))).toBe(false);
  });

  it("hands the run size to the sidecar as checked integers", async () => {
    const backend = await initializedBackend();
    const handle = await backend.startSandbox(
      spec({ resources: { memoryBytes: 2 * 1024 ** 3, nanoCpus: 2_000_000_000 } }),
    );
    expect(JSON.parse(envOf(sidecarOf(handle.id)).SIDECAR_RUNNER_RESOURCES_JSON!)).toEqual({
      memoryBytes: 2 * 1024 ** 3,
      nanoCpus: 2_000_000_000,
    });
  });

  it("hands the sidecar the start spec's lifetime, never the launch spec's", async () => {
    const backend = await initializedBackend();
    const handle = await backend.startSandbox(
      spec({
        maxLifetimeSeconds: 900,
        sidecar: { runToken: "run-token-value", integrations: [], maxLifetimeSeconds: 99_999 },
      }),
    );
    expect(envOf(sidecarOf(handle.id)).SIDECAR_MAX_LIFETIME_SECONDS).toBe("900");
  });

  it("discards a workspace or run size the caller put in the launch spec", async () => {
    const backend = await initializedBackend();
    const handle = await backend.startSandbox(
      spec({
        sidecar: {
          runToken: "run-token-value",
          integrations: [],
          workspace: { kind: "docker-archive", container: "someone-else", volume: "v", root: "/" },
          runnerResources: { memoryBytes: 1, nanoCpus: 1 },
        },
      }),
    );
    const env = envOf(sidecarOf(handle.id));
    expect(env.SIDECAR_WORKSPACE_JSON).toBeUndefined();
    expect(env.SIDECAR_RUNNER_RESOURCES_JSON).toBeUndefined();
    // No workspace of its own: no engine access either.
    expect(sidecarOf(handle.id).body.HostConfig.Binds).toBeUndefined();
  });

  for (const id of [
    "../etc",
    "run 1",
    "run:1",
    "-run",
    "",
    "x".repeat(65),
    "run/1",
    "run\u00001",
  ]) {
    it(`refuses the id ${JSON.stringify(id)} before any engine call`, async () => {
      const backend = await initializedBackend();
      await expect(backend.startSandbox(spec({ id }))).rejects.toThrow(/Invalid sandbox id/);
      await expect(backend.stopSandbox(id)).rejects.toThrow(/Invalid sandbox id/);
      expect(engine.calls).toEqual([]);
    });
  }

  for (const resources of [
    { memoryBytes: 0, nanoCpus: 1 },
    { memoryBytes: 1.5, nanoCpus: 1 },
    { memoryBytes: 1, nanoCpus: -1 },
    { memoryBytes: 1, nanoCpus: Number.POSITIVE_INFINITY },
  ]) {
    it(`refuses the run size ${JSON.stringify(resources)} before any engine call`, async () => {
      const backend = await initializedBackend();
      await expect(backend.startSandbox(spec({ resources }))).rejects.toThrow(
        /Invalid sandbox resources/,
      );
      expect(engine.calls).toEqual([]);
    });
  }
});

describe("DockerSandboxBackend — the workspace volume's mount options", () => {
  const previous = process.env.WORKSPACE_TMPFS_SIZE_MB;

  afterEach(() => {
    if (previous === undefined) delete process.env.WORKSPACE_TMPFS_SIZE_MB;
    else process.env.WORKSPACE_TMPFS_SIZE_MB = previous;
    _resetCacheForTesting();
  });

  it("a memory-backed volume is mounted nosuid and nodev, and still allows exec", async () => {
    process.env.WORKSPACE_TMPFS_SIZE_MB = "64";
    _resetCacheForTesting();
    const handle = await (await initializedBackend()).startSandbox(spec({ workspace: true }));

    const opts = engine.volumeDriverOpts.get(`appstrate-ws-${handle.id}`)!;
    expect(opts.type).toBe("tmpfs");
    expect(opts.o!.split(",").sort()).toEqual(
      ["size=64m", "uid=1001", "gid=1001", "nosuid", "nodev"].sort(),
    );
  });

  it("a disk-backed volume carries no mount options", async () => {
    process.env.WORKSPACE_TMPFS_SIZE_MB = "0";
    _resetCacheForTesting();
    // The disk path's ownership init container is not served by this fake
    // engine: the start fails after the volume was created, which is all this reads.
    await (
      await initializedBackend()
    )
      .startSandbox(spec({ id: "run_disk", workspace: true }))
      .catch(() => undefined);

    expect(engine.volumeDriverOpts.get("appstrate-ws-run_disk")).toEqual({});
  });
});

describe("DockerSandboxBackend — the runner image of the sidecar", () => {
  // Same tag as the default SIDECAR_IMAGE: the two are a version contract (`@appstrate/env`).
  const configured = "registry.example/appstrate-mcp-runner-pi:latest";
  const previous = process.env.RUNNER_IMAGE_PI;

  afterEach(() => {
    if (previous === undefined) delete process.env.RUNNER_IMAGE_PI;
    else process.env.RUNNER_IMAGE_PI = previous;
    _resetCacheForTesting();
  });

  it("hands the sidecar the configured RUNNER_IMAGE_PI", async () => {
    process.env.RUNNER_IMAGE_PI = configured;
    _resetCacheForTesting();
    const handle = await (await initializedBackend()).startSandbox(spec());

    expect(envOf(sidecarOf(handle.id)).RUNNER_IMAGE_PI).toBe(configured);
  });
});

describe("DockerSandboxBackend — the engine must confine an archive to its destination", () => {
  it("initialize asks the engine, and removes the probe's holder and volume", async () => {
    const backend = new DockerSandboxBackend();

    await backend.initialize();
    await backend.shutdown();

    const archiveCalls = engine.calls.filter((call) => /\/archive$/.test(call));
    expect(archiveCalls.map((call) => call.split(" ")[0])).toEqual(["PUT", "HEAD", "PUT", "HEAD"]);
    expect(engine.calls.some((call) => /^GET \/containers\/.+\/changes$/.test(call))).toBe(true);
    expect(engine.containers).toEqual([]);
    expect([...engine.volumes]).toEqual([]);
  });

  /** What a start answers on an engine not found confining: neither the socket nor the version. */
  const socketPattern = getEnv().DOCKER_SOCKET.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const notReady =
    /^The sandbox backend is not ready: its Docker engine has not met the platform's requirements\. An administrator finds the detail in the platform's logs\.$/;

  it("on an engine that writes out of the volume, initialize says so for the operator, a start says only that it is not ready", async () => {
    engine.archiveWrite = "escapes";
    engine.version = "29.6.2";
    const backend = new DockerSandboxBackend();

    await expect(backend.initialize()).rejects.toThrow(
      new RegExp(
        `^The Docker engine at ${socketPattern} \\(Docker Engine 29\\.6\\.2\\) writes an archive entry through a link out of its destination \\(\\/appstrate-engine-probe\\.txt\\); the Docker sandbox backend needs Docker Engine 29\\.7\\.1 or newer\\.$`,
      ),
    );
    const refused = await backend.startSandbox(spec()).catch((err: Error) => err);
    expect(refused).toBeInstanceOf(Error);
    expect((refused as Error).message).toMatch(notReady);
    expect((refused as Error).message).not.toContain(getEnv().DOCKER_SOCKET);
    expect(engine.networks.size).toBe(0);
    expect(engine.containers).toEqual([]);
    expect([...engine.volumes]).toEqual([]);

    engine.archiveWrite = "confined";
    await backend.initialize();
    await backend.shutdown();
    expect((await backend.startSandbox(spec())).id).toBe(spec().id);
  });

  it("on an engine that refuses the write through the link, nothing is proven and no sandbox starts", async () => {
    engine.archiveWrite = "refused";
    engine.version = "29.7.0";
    const backend = new DockerSandboxBackend();

    await expect(backend.initialize()).rejects.toThrow(
      new RegExp(
        `^The Docker engine at ${socketPattern} \\(Docker Engine 29\\.7\\.0\\) did not complete the engine check's write through a link \\(the engine answered: .*path escapes from parent.*\\), so the platform cannot establish that it confines an archive to its destination; the Docker sandbox backend needs Docker Engine 29\\.7\\.1 or newer\\.$`,
      ),
    );
    await expect(backend.startSandbox(spec())).rejects.toThrow(notReady);
    expect(engine.containers).toEqual([]);
    expect([...engine.volumes]).toEqual([]);
  });

  it("warns at initialize when it runs in a container whose network it did not detect", async () => {
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    const undetected = "The platform runs in a container whose Docker network was not detected";
    const warned = () =>
      warn.mock.calls.filter(([message]) => String(message).startsWith(undetected));
    try {
      // On the host: the loopback port the engine publishes is this process's own.
      await initializedBackend({ inContainer: async () => false });
      expect(warned()).toHaveLength(0);

      // In a container sharing a network with its sandboxes.
      _resetPlatformNetworkCacheForTesting();
      engine.platformInContainer = true;
      await initializedBackend({ inContainer: async () => true });
      expect(warned()).toHaveLength(0);

      _resetPlatformNetworkCacheForTesting();
      engine.platformInContainer = false;
      await initializedBackend({ inContainer: async () => true });
      expect(warned()).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("refuses a start before any initialize, and touches nothing", async () => {
    const backend = new DockerSandboxBackend({ probeEngine: fakeProbe() });

    await expect(backend.startSandbox(spec({ workspace: true }))).rejects.toThrow(notReady);
    expect(engine.calls).toEqual([]);
  });

  it("refuses a start after a probe that failed without an answer, until one answers", async () => {
    let failure: Error | null = new Error("engine: no answer");
    const backend = new DockerSandboxBackend({ probeEngine: fakeProbe(() => failure) });

    await expect(backend.initialize()).rejects.toThrow("engine: no answer");
    await expect(backend.startSandbox(spec())).rejects.toThrow(notReady);
    expect(engine.networks.size).toBe(0);

    failure = null;
    await backend.initialize();
    await backend.shutdown();
    expect((await backend.startSandbox(spec())).id).toBe(spec().id);
  });

  it("starts after a confining answer, and a later probe that fails without an answer keeps it", async () => {
    let failure: Error | null = null;
    const backend = new DockerSandboxBackend({ probeEngine: fakeProbe(() => failure) });
    await backend.initialize();

    failure = new Error("engine: no answer");
    await expect(backend.initialize()).rejects.toThrow("engine: no answer");
    await backend.shutdown();
    expect((await backend.startSandbox(spec())).id).toBe(spec().id);
  });
});

describe("DockerSandboxBackend — the holders' empty image", () => {
  function holdersOf(ids: readonly string[]): CreatedContainer[] {
    return ids.map((id) =>
      engine.containers.find((c) => c.name === `appstrate-workspace-holder-${id}`)!,
    );
  }

  it("initialize imports it from an empty tar when the engine lacks it, and only then", async () => {
    engine.hasEmptyImage = false;
    const backend = new DockerSandboxBackend();

    await backend.initialize();
    await backend.initialize();
    await backend.shutdown();

    expect(engine.imports).toHaveLength(1);
    expect(engine.imports[0]!.contentType).toBe("application/x-tar");
    expect(engine.imports[0]!.bytes).toEqual(new Uint8Array(1024));
    expect(engine.calls).not.toContain(`POST /images/create?fromImage=${EMPTY_ROOTFS_IMAGE}`);
  });

  it("concurrent starts that find it gone import it once, and every holder uses it", async () => {
    const backend = await initializedBackend();
    engine.hasEmptyImage = false;

    const ids = ["run_a", "run_b", "run_c"];
    await Promise.all(ids.map((id) => backend.startSandbox(spec({ id, workspace: true }))));

    expect(engine.imports).toHaveLength(1);
    expect(holdersOf(ids).map((h) => h.body.Image)).toEqual(ids.map(() => EMPTY_ROOTFS_IMAGE));
  });

  it("a start after it disappeared imports it again", async () => {
    const backend = await initializedBackend();
    await backend.startSandbox(spec({ id: "run_before", workspace: true }));
    expect(engine.imports).toHaveLength(0);

    // An operator pruned it.
    engine.hasEmptyImage = false;
    await backend.startSandbox(spec({ id: "run_after", workspace: true }));

    expect(engine.imports).toHaveLength(1);
    expect(holdersOf(["run_after"])[0]!.body.Image).toBe(EMPTY_ROOTFS_IMAGE);
  });
});

describe("DockerSandboxBackend.stopSandbox", () => {
  it("removes every container of the sandbox, its network and its volume, and is idempotent", async () => {
    const backend = await initializedBackend();
    const handle = await backend.startSandbox(spec({ workspace: true }));
    // A runner the sidecar started, labelled with the sandbox id like it does.
    engine.containers.push({
      name: "appstrate-integ-sandbox-x",
      id: "id-runner",
      state: "running",
      created: Math.floor(Date.now() / 1000),
      body: {
        Image: "appstrate-mcp-runner-pi:latest",
        Env: [],
        HostConfig: {},
        Labels: { "appstrate.run": handle.id, "appstrate.managed": "true" },
      },
    });
    // Another sandbox on the same engine.
    const other = await backend.startSandbox(spec({ id: "run_other" }));

    await backend.stopSandbox(handle.id);

    expect(engine.containers.map((c) => c.name)).toEqual([`appstrate-sidecar-${other.id}`]);
    expect([...engine.networks]).toEqual([`appstrate-exec-${other.id}`]);
    expect([...engine.volumes]).toEqual([]);
    // Stopped (graceful) before removed.
    const stop = engine.calls.indexOf(`POST /containers/id-appstrate-sidecar-${handle.id}/stop`);
    const remove = engine.calls.indexOf(`DELETE /containers/id-appstrate-sidecar-${handle.id}`);
    expect(stop).toBeGreaterThan(-1);
    expect(remove).toBeGreaterThan(stop);

    await backend.stopSandbox(handle.id);
    await backend.stopSandbox("run_never_started");
  });
});

describe("DockerSandboxBackend.stopSandbox — an id with nothing on the engine", () => {
  it("is a no-op: it only lists and asks for removals the engine answers 404", async () => {
    const backend = new DockerSandboxBackend();
    await backend.stopSandbox("run_unknown");

    expect(engine.calls).toEqual([
      "GET /containers/json",
      "GET /containers/json",
      "DELETE /networks/appstrate-exec-run_unknown",
      "DELETE /volumes/appstrate-ws-run_unknown",
    ]);
  });
});

describe("DockerSandboxBackend.cleanupOrphans", () => {
  /** Age every container of sandbox `id` far past the boot deadline. */
  function age(id: string): void {
    for (const c of engine.containers) {
      if (c.body.Labels["appstrate.run"] === id) c.created = 0;
    }
  }

  /** A runner the sidecar of sandbox `id` started, labelled with the id like it does. */
  function runnerOf(id: string, state: CreatedContainer["state"]): void {
    engine.containers.push({
      name: `appstrate-integ-${id}`,
      id: `id-runner-${id}`,
      state,
      created: 0,
      body: {
        Image: "appstrate-mcp-runner-pi:latest",
        Env: [],
        HostConfig: {},
        Labels: { "appstrate.run": id, "appstrate.managed": "true" },
      },
    });
  }

  it("never touches a running sandbox nobody asked to stop, however old", async () => {
    const backend = await initializedBackend();
    const handle = await backend.startSandbox(spec({ workspace: true }));
    runnerOf(handle.id, "running");
    age(handle.id);
    const before = engine.containers.map((c) => `${c.name}:${c.state}`);

    const report = await backend.cleanupOrphans();

    expect(engine.containers.map((c) => `${c.name}:${c.state}`)).toEqual(before);
    expect([...engine.networks]).toEqual([`appstrate-exec-${handle.id}`]);
    expect([...engine.volumes]).toEqual([`appstrate-ws-${handle.id}`]);
    expect(report.sandboxes).toBe(0);
  });

  it("reclaims what a sandbox whose sidecar exited left behind", async () => {
    const backend = await initializedBackend();
    const handle = await backend.startSandbox(spec({ workspace: true }));
    runnerOf(handle.id, "exited");
    // The sidecar exited on its own; its holder was never started.
    sidecarOf(handle.id).state = "exited";
    age(handle.id);

    const report = await backend.cleanupOrphans();

    expect(engine.containers).toEqual([]);
    expect([...engine.networks]).toEqual([]);
    expect([...engine.volumes]).toEqual([]);
    expect(report).toEqual({ sandboxes: 1, workspaces: 1 });
  });
});

describe("DockerSandboxBackend.listSandboxes", () => {
  /** A managed container of sandbox `id` in `state`, as a runner the sidecar started. */
  function containerOf(id: string, name: string, state: CreatedContainer["state"]): void {
    engine.containers.push({
      name,
      id: `id-${name}`,
      state,
      created: Math.floor(Date.now() / 1000),
      body: {
        Image: "appstrate-mcp-runner-pi:latest",
        Env: [],
        HostConfig: {},
        Labels: { "appstrate.run": id, "appstrate.managed": "true" },
      },
    });
  }

  it("lists each sandbox with a running container once, whoever started it", async () => {
    const backend = await initializedBackend();
    const mine = await backend.startSandbox(spec({ workspace: true }));
    containerOf(mine.id, "runner-mine", "running");
    // Another instance's sandbox on the same engine: only its labels are read.
    containerOf("run_elsewhere", "sidecar-elsewhere", "running");

    expect([...(await backend.listSandboxes())].sort()).toEqual([mine.id, "run_elsewhere"].sort());
  });

  it("lists a sandbox whose runner outlived its sidecar, and not one with nothing running", async () => {
    const backend = await initializedBackend();
    const orphanRunner = await backend.startSandbox(spec({ id: "run_runner_left" }));
    sidecarOf(orphanRunner.id).state = "exited";
    containerOf(orphanRunner.id, "runner-left", "running");
    const finished = await backend.startSandbox(spec({ id: "run_all_exited", workspace: true }));
    sidecarOf(finished.id).state = "exited";

    expect(await backend.listSandboxes()).toEqual([orphanRunner.id]);
  });

  it("lists nothing on an empty engine, and nothing after a stop", async () => {
    const backend = await initializedBackend();
    expect(await backend.listSandboxes()).toEqual([]);
    const handle = await backend.startSandbox(spec());
    await backend.stopSandbox(handle.id);
    expect(await backend.listSandboxes()).toEqual([]);
  });

  it("leaves out a container with no sandbox id and one this platform does not manage", async () => {
    const backend = new DockerSandboxBackend();
    engine.containers.push(
      {
        name: "imagepin",
        id: "id-imagepin",
        state: "running",
        created: 0,
        body: { Image: "x", Env: [], HostConfig: {}, Labels: { "appstrate.run": "run_pin" } },
      },
      {
        name: "unlabelled",
        id: "id-unlabelled",
        state: "running",
        created: 0,
        body: { Image: "x", Env: [], HostConfig: {}, Labels: { "appstrate.managed": "true" } },
      },
    );
    expect(await backend.listSandboxes()).toEqual([]);
  });
});

describe("DockerSandboxBackend — the lifetime, enforced from the host", () => {
  const LIFETIME = 600;
  /** The expiry margin past a deadline, in ms (60 s). */
  const MARGIN_MS = 60_000;

  /** A sandbox's leftovers with a deadline long past, as another build or instance left them. */
  function expiredOnEngine(id: string, deadline: string | null): void {
    const network = `appstrate-exec-${id}`;
    engine.networks.add(network);
    engine.networkLabels.set(network, {
      "appstrate.run": id,
      ...(deadline === null ? {} : { "appstrate.deadline": deadline }),
    });
    engine.containers.push({
      name: `appstrate-sidecar-${id}`,
      id: `id-appstrate-sidecar-${id}`,
      state: "running",
      created: 0,
      body: {
        Image: "appstrate-sidecar:latest",
        Env: [],
        HostConfig: {},
        Labels: { "appstrate.run": id, "appstrate.managed": "true" },
      },
    });
  }

  function gone(id: string): boolean {
    return (
      !engine.containers.some((c) => c.body.Labels["appstrate.run"] === id) &&
      !engine.networks.has(`appstrate-exec-${id}`) &&
      !engine.volumes.has(`appstrate-ws-${id}`)
    );
  }

  it("records the sandbox's deadline on its run network", async () => {
    const before = Math.floor(Date.now() / 1000);
    const handle = await (
      await initializedBackend()
    ).startSandbox(spec({ maxLifetimeSeconds: LIFETIME }));
    const after = Math.floor(Date.now() / 1000);

    const labels = labelsOf(`appstrate-exec-${handle.id}`);
    expect(labels["appstrate.run"]).toBe(handle.id);
    const deadline = Number(labels["appstrate.deadline"]);
    expect(deadline).toBeGreaterThanOrEqual(before + LIFETIME);
    expect(deadline).toBeLessThanOrEqual(after + LIFETIME);
    expect(envOf(sidecarOf(handle.id)).SIDECAR_MAX_LIFETIME_SECONDS).toBe(String(LIFETIME));
  });

  it("refuses a lifetime that is not a positive whole number of seconds", async () => {
    for (const maxLifetimeSeconds of [0, -1, 1.5, Number.NaN]) {
      await expect(
        (await initializedBackend()).startSandbox(spec({ maxLifetimeSeconds })),
      ).rejects.toThrow(/maxLifetimeSeconds/);
    }
    expect(engine.calls).toEqual([]);
  });

  it("stops a sandbox past its deadline and the margin, and leaves one before", async () => {
    const backend = await initializedBackend();
    const start = Date.now();
    const expired = await backend.startSandbox(
      spec({ id: "run_expired", workspace: true, maxLifetimeSeconds: LIFETIME }),
    );
    const longer = await backend.startSandbox(
      spec({ id: "run_longer", workspace: true, maxLifetimeSeconds: LIFETIME * 2 }),
    );

    // Past the deadline but inside the margin: nothing yet.
    const insideMargin = start + LIFETIME * 1000 + MARGIN_MS - 5_000;
    expect(await backend.expireSandboxes({ now: insideMargin })).toBe(0);
    expect(gone(expired.id)).toBe(false);

    const pastMargin = Date.now() + LIFETIME * 1000 + MARGIN_MS + 1_000;
    expect(await backend.expireSandboxes({ now: pastMargin })).toBe(1);
    expect(gone(expired.id)).toBe(true);
    expect(gone(longer.id)).toBe(false);
    expect(sidecarOf(longer.id).state).toBe("running");
  });

  it("leaves a sandbox with no deadline record, however old", async () => {
    expiredOnEngine("run_no_record", null);
    const backend = new DockerSandboxBackend();

    expect(await backend.expireSandboxes()).toBe(0);
    expect(gone("run_no_record")).toBe(false);
  });

  it("retries a stop that failed on the next pass", async () => {
    expiredOnEngine("run_stuck", "1");
    engine.stuckNetworks.add("appstrate-exec-run_stuck");
    const backend = new DockerSandboxBackend();

    expect(await backend.expireSandboxes()).toBe(0);
    expect(engine.networks.has("appstrate-exec-run_stuck")).toBe(true);

    engine.stuckNetworks.clear();
    expect(await backend.expireSandboxes()).toBe(1);
    expect(gone("run_stuck")).toBe(true);
  });

  it("bounds a stop that never settles: the others stop, and the next pass runs", async () => {
    const backend = new DockerSandboxBackend({ expiryIntervalMs: 10, expiryCallTimeoutMs: 50 });
    for (const id of ["run_hung", "run_a", "run_b"]) expiredOnEngine(id, "1");
    engine.hangingStops.add("run_hung");

    const startedAt = Date.now();
    expect(await backend.expireSandboxes()).toBe(2);
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(gone("run_a") && gone("run_b")).toBe(true);
    expect(gone("run_hung")).toBe(false);

    await backend.initialize();
    expiredOnEngine("run_later", "1");
    for (let i = 0; i < 100 && !gone("run_later"); i++) await Bun.sleep(10);
    await backend.shutdown();
    expect(gone("run_later")).toBe(true);
  });

  it("bounds a listing that never settles, and the next pass runs", async () => {
    const backend = new DockerSandboxBackend({ expiryIntervalMs: 10, expiryCallTimeoutMs: 50 });
    expiredOnEngine("run_behind_hung_listing", "1");
    engine.hangListing = true;

    const startedAt = Date.now();
    expect(await backend.expireSandboxes()).toBe(0);
    expect(Date.now() - startedAt).toBeLessThan(1_000);

    await backend.initialize();
    await Bun.sleep(150);
    engine.hangListing = false;
    for (let i = 0; i < 100 && !gone("run_behind_hung_listing"); i++) await Bun.sleep(10);
    await backend.shutdown();
    expect(gone("run_behind_hung_listing")).toBe(true);
  });

  it("runs the passes from initialize() until shutdown()", async () => {
    const backend = new DockerSandboxBackend({ expiryIntervalMs: 10 });
    expiredOnEngine("run_before_shutdown", "1");

    await backend.initialize();
    for (let i = 0; i < 100 && !gone("run_before_shutdown"); i++) await Bun.sleep(10);
    expect(gone("run_before_shutdown")).toBe(true);

    await backend.shutdown();
    expiredOnEngine("run_after_shutdown", "1");
    await Bun.sleep(100);
    expect(gone("run_after_shutdown")).toBe(false);
  });

  it("cleanupOrphans runs the same expiry once and counts it", async () => {
    expiredOnEngine("run_expired_at_boot", "1");
    const backend = new DockerSandboxBackend();

    const report = await backend.cleanupOrphans();

    expect(gone("run_expired_at_boot")).toBe(true);
    expect(report.sandboxes).toBe(1);
  });
});
