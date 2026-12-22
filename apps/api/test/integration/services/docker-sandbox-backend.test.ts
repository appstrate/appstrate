// SPDX-License-Identifier: Apache-2.0

// @run-tests docker — starts real sandboxes on the engine.

/**
 * The Docker sandbox backend against a real Docker engine: the one
 * `services/docker.ts` talks to (`DOCKER_SOCKET`). The test process plays the
 * platform on the host, so it reaches the sidecar through the loopback port.
 *
 * Opt-in like the other Docker suites (`TEST_DOCKER=1`, always on in CI), and
 * it needs `SIDECAR_IMAGE`, `RUNNER_IMAGE_PI` and `WORKSPACE_INIT_IMAGE` already
 * present on that engine: it pulls and builds nothing, and skips with a warning
 * otherwise. The holders' empty image is imported when the engine lacks it, and
 * left in place. The backend goes through `initialize()` first, as at boot: no
 * sandbox starts on an engine its probe has not found confining an archive to
 * its destination.
 *
 * Every engine call it makes is scoped to the sandbox ids it creates (unique
 * per run of the suite): the engine may be shared, so the orphan pass is
 * exercised on those ids' containers only, never on the instance-wide
 * `appstrate.managed` set (`cleanupOrphans` itself is covered by the unit
 * suite against a stubbed engine). The reconciler pass lists every sandbox on
 * the engine but stops only those whose run this suite's database records as
 * finished: the ones it seeds.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { _resetCacheForTesting, getEnv } from "@appstrate/env";
import type { SandboxStartSpec } from "@appstrate/core/platform-types";
import { DockerSandboxBackend } from "../../../src/services/orchestrator/docker-sandbox-backend.ts";
import {
  EMPTY_ROOTFS_IMAGE,
  ensureEmptyRootfsImage,
  reclaimFinishedContainers,
} from "../../../src/services/docker.ts";
import { db } from "@appstrate/db/client";
import { runs } from "@appstrate/db/schema";
import {
  SANDBOX_RECONCILE_GRACE_MS,
  reconcileSandboxes,
} from "../../../src/services/orchestrator/sandbox-reconciler.ts";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext } from "../../helpers/auth.ts";
import { seedPackage } from "../../helpers/seed.ts";

const DOCKER_SOCKET = process.env.DOCKER_SOCKET ?? "/var/run/docker.sock";
const DOCKER_TCP = /^https?:\/\//.test(DOCKER_SOCKET);
const TIMEOUT = 60_000;

/** The engine API, at the address `services/docker.ts` uses. */
function engine(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(DOCKER_TCP ? `${DOCKER_SOCKET}${path}` : `http://localhost${path}`, {
    ...init,
    ...(DOCKER_TCP ? {} : { unix: DOCKER_SOCKET }),
  });
}

async function engineHasImage(image: string): Promise<boolean> {
  try {
    return (await engine(`/images/${encodeURIComponent(image)}/json`)).ok;
  } catch {
    return false;
  }
}

const enabled = process.env.TEST_DOCKER === "1" || process.env.CI === "true";
const images = [getEnv().SIDECAR_IMAGE, getEnv().RUNNER_IMAGE_PI, getEnv().WORKSPACE_INIT_IMAGE];
const present = enabled ? await Promise.all(images.map(engineHasImage)) : [];
const RUN = enabled && present.every(Boolean);
if (enabled && !RUN) {
  console.warn(
    `[docker-sandbox-backend] skipped — on ${DOCKER_SOCKET}: ` +
      images.map((image, i) => `${image}=${present[i] ? "present" : "absent"}`).join(" "),
  );
}

const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
const started: string[] = [];
const backend = new DockerSandboxBackend();

function spec(id: string, workspace: boolean, maxLifetimeSeconds = 600): SandboxStartSpec {
  started.push(id);
  return {
    id,
    sidecar: { runToken: "e2e-run-token", sidecarAuthToken: "e2e-sidecar-token", integrations: [] },
    workspace,
    resources: null,
    maxLifetimeSeconds,
  };
}

async function listByRun(id: string): Promise<Array<{ Id: string; State: string }>> {
  const filters = encodeURIComponent(JSON.stringify({ label: [`appstrate.run=${id}`] }));
  const res = await engine(`/containers/json?all=true&filters=${filters}`);
  return (await res.json()) as Array<{ Id: string; State: string }>;
}

async function exists(kind: "networks" | "volumes", name: string): Promise<boolean> {
  return (await engine(`/${kind}/${encodeURIComponent(name)}`)).ok;
}

/** The first entry of a tar archive the engine's archive API served. */
function firstTarEntry(tar: Uint8Array): { type: string; size: number; content: string } {
  const field = (from: number, to: number) =>
    new TextDecoder().decode(tar.subarray(from, to)).replace(/\0.*$/s, "").trim();
  const size = parseInt(field(124, 136), 8);
  return {
    type: field(156, 157),
    size,
    content: new TextDecoder().decode(tar.subarray(512, 512 + size)),
  };
}

/** `GET /containers/{name}/archive?path=…`: the status, and the first entry when served. */
async function archive(
  container: string,
  path: string,
): Promise<{ status: number; entry?: ReturnType<typeof firstTarEntry> }> {
  const res = await engine(`/containers/${container}/archive?path=${encodeURIComponent(path)}`);
  if (!res.ok) return { status: res.status };
  return { status: res.status, entry: firstTarEntry(new Uint8Array(await res.arrayBuffer())) };
}

/** A one-file tar archive, as the archive API takes it. */
function tarOf(name: string, content: Uint8Array): Uint8Array {
  const header = new Uint8Array(512);
  const put = (text: string, at: number) => header.set(new TextEncoder().encode(text), at);
  const octal = (n: number, width: number) => n.toString(8).padStart(width - 1, "0") + "\0";
  put(name, 0);
  put(octal(0o644, 8), 100);
  put(octal(1001, 8), 108);
  put(octal(1001, 8), 116);
  put(octal(content.length, 12), 124);
  put(octal(Math.floor(Date.now() / 1000), 12), 136);
  put("        ", 148);
  put("0", 156);
  put("ustar\0" + "00", 257);
  put(
    octal(
      header.reduce((sum, b) => sum + b, 0),
      7,
    ),
    148,
  );
  const blocks = Math.ceil(content.length / 512);
  const tar = new Uint8Array(512 + blocks * 512 + 1024);
  tar.set(header, 0);
  tar.set(content, 512);
  return tar;
}

/** `PUT /containers/{name}/archive?path=…` with `tar`: the status and the engine's message. */
async function putArchive(
  container: string,
  path: string,
  tar: Uint8Array,
): Promise<{ status: number; message: string }> {
  const res = await engine(`/containers/${container}/archive?path=${encodeURIComponent(path)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/x-tar" },
    body: tar,
  });
  return { status: res.status, message: await res.text() };
}

/**
 * Run `script` to completion in a container of sandbox `id` that mounts its
 * workspace at `/workspace`, as the runner's user unless `user` says otherwise,
 * then remove it. Returns the exit code.
 */
async function runInWorkspace(id: string, script: string, user = "1001"): Promise<number> {
  const created = await engine("/containers/create", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      Image: getEnv().WORKSPACE_INIT_IMAGE,
      User: user,
      Cmd: ["sh", "-c", script],
      HostConfig: { NetworkMode: "none", Binds: [`appstrate-ws-${id}:/workspace`] },
      Labels: { "appstrate.run": id, "appstrate.managed": "true" },
    }),
  });
  expect(created.status).toBe(201);
  const { Id: container } = (await created.json()) as { Id: string };
  try {
    expect((await engine(`/containers/${container}/start`, { method: "POST" })).status).toBe(204);
    const waited = await engine(`/containers/${container}/wait`, { method: "POST" });
    return ((await waited.json()) as { StatusCode: number }).StatusCode;
  } finally {
    await engine(`/containers/${container}?force=true`, { method: "DELETE" });
  }
}

async function waitForHealth(controlUrl: string): Promise<Response> {
  const deadline = Date.now() + 30_000;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${controlUrl}/health`, { signal: AbortSignal.timeout(2_000) });
      if (res.ok) return res;
      lastError = new Error(`status ${res.status}`);
    } catch (err) {
      lastError = err;
    }
    await Bun.sleep(250);
  }
  throw new Error(`sidecar at ${controlUrl} never answered /health: ${String(lastError)}`);
}

beforeAll(async () => {
  if (RUN) await backend.initialize();
}, TIMEOUT);

afterAll(() => backend.shutdown());

// After each test, not at the end: a shared engine's address pool holds few
// networks. A running sidecar gets its SIGTERM grace before removal: past the
// 5 s default.
afterEach(async () => {
  await Promise.allSettled(started.splice(0).map((id) => backend.stopSandbox(id)));
}, TIMEOUT);

describe.skipIf(!RUN)("DockerSandboxBackend on a real engine", () => {
  it(
    "serves /health on a loopback port, publishes nothing else, and stop leaves nothing",
    async () => {
      const id = `run_sbx_e2e_${suffix}_a`;
      const handle = await backend.startSandbox(spec(id, true));

      expect(handle.controlUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      const health = await waitForHealth(handle.controlUrl);
      expect(health.status).toBe(200);

      const sidecar = (await (await engine(`/containers/appstrate-sidecar-${id}/json`)).json()) as {
        HostConfig: { PortBindings: Record<string, Array<{ HostIp: string }>> | null };
        NetworkSettings: { Ports: Record<string, Array<{ HostIp: string }> | null> };
      };
      expect(Object.keys(sidecar.HostConfig.PortBindings ?? {})).toEqual(["8080/tcp"]);
      expect(sidecar.NetworkSettings.Ports["8080/tcp"]?.map((b) => b.HostIp)).toEqual([
        "127.0.0.1",
      ]);

      const holder = (await (
        await engine(`/containers/appstrate-workspace-holder-${id}/json`)
      ).json()) as {
        State: { Status: string };
        Config: { Env: string[] | null };
        HostConfig: { NetworkMode: string; Binds: string[] };
      };
      expect(holder.State.Status).toBe("created");
      expect(holder.HostConfig.NetworkMode).toBe("none");
      expect(holder.HostConfig.Binds).toEqual([`appstrate-ws-${id}:/workspace`]);

      await backend.stopSandbox(id);

      expect(await listByRun(id)).toEqual([]);
      expect(await exists("networks", `appstrate-exec-${id}`)).toBe(false);
      expect(await exists("volumes", `appstrate-ws-${id}`)).toBe(false);
      // Idempotent.
      await backend.stopSandbox(id);
    },
    TIMEOUT,
  );

  it(
    "the orphan pass never touches a running sandbox nobody asked to stop, however old, and reclaims a dead one's containers",
    async () => {
      const live = `run_sbx_e2e_${suffix}_live`;
      const dead = `run_sbx_e2e_${suffix}_dead`;
      await backend.startSandbox(spec(live, true));
      await backend.startSandbox(spec(dead, true));
      // The dead sandbox's sidecar exits; its holder stays `created`.
      const stop = await engine(`/containers/appstrate-sidecar-${dead}/stop?t=1`, {
        method: "POST",
      });
      expect([204, 304]).toContain(stop.status);

      // An hour from now, every `created` container is past the boot deadline:
      // only a running container of the same sandbox keeps the holder.
      const later = Date.now() + 3_600_000;
      for (const id of [live, dead]) {
        await reclaimFinishedContainers(["appstrate.managed=true", `appstrate.run=${id}`], later);
      }

      const liveStates = (await listByRun(live)).map((c) => c.State).sort();
      expect(liveStates).toEqual(["created", "running"]);
      expect(await listByRun(dead)).toEqual([]);
      expect(await exists("networks", `appstrate-exec-${live}`)).toBe(true);
      expect(await exists("volumes", `appstrate-ws-${live}`)).toBe(true);
    },
    TIMEOUT,
  );

  it(
    "the holder has an empty root: the archive API serves the workspace, and a symlink out of it reaches no image file",
    async () => {
      await ensureEmptyRootfsImage();
      const id = `run_sbx_e2e_${suffix}_root`;
      await backend.startSandbox(spec(id, true));
      const holderName = `appstrate-workspace-holder-${id}`;
      const holder = (await (await engine(`/containers/${holderName}/json`)).json()) as {
        Image: string;
        Config: { Image: string };
      };
      expect(holder.Config.Image).toBe(EMPTY_ROOTFS_IMAGE);
      const image = (await (await engine(`/images/${holder.Image}/json`)).json()) as {
        Size: number;
      };
      expect(image.Size).toBe(0);

      // A container writes a file and plants symlinks in the workspace, then exits.
      expect(
        await runInWorkspace(
          id,
          "echo hello > /workspace/f.txt && ln -s /etc /workspace/etc && ln -s /bin /workspace/bin && ln -s /etc/hostname /workspace/h",
        ),
      ).toBe(0);

      const file = await archive(holderName, "/workspace/f.txt");
      expect(file.status).toBe(200);
      expect(file.entry?.content).toBe("hello\n");

      // A symlink as the last component is served as the link itself.
      expect((await archive(holderName, "/workspace/h")).entry?.type).toBe("2");
      // Crossing one resolves in the holder's root, which holds no image file.
      expect((await archive(holderName, "/workspace/bin/sh")).status).toBe(404);
      expect((await archive(holderName, "/workspace/etc/os-release")).status).toBe(404);
      // The engine's own placeholder for the hostname mount: an empty file.
      const hostname = await archive(holderName, "/workspace/etc/hostname");
      expect(hostname.status).toBe(200);
      expect(hostname.entry?.size).toBe(0);
    },
    TIMEOUT,
  );

  it(
    "the workspace stays mounted for the sandbox's life, through the sidecar's read-only mount alone",
    async () => {
      const id = `run_sbx_e2e_${suffix}_pin`;
      await backend.startSandbox(spec(id, true));
      const volume = `appstrate-ws-${id}`;
      const holderName = `appstrate-workspace-holder-${id}`;

      const sidecar = (await (await engine(`/containers/appstrate-sidecar-${id}/json`)).json()) as {
        State: { Running: boolean };
        Mounts: Array<{ Type: string; Name?: string; Destination: string; RW: boolean }>;
      };
      expect(sidecar.State.Running).toBe(true);
      expect(sidecar.Mounts.filter((m) => m.Type === "volume")).toEqual([
        expect.objectContaining({
          Name: volume,
          Destination: "/.appstrate-workspace-pin",
          RW: false,
        }),
      ]);

      // Written through the holder, with no runner: read back.
      const put = await putArchive(
        holderName,
        "/workspace",
        tarOf("placed.txt", new TextEncoder().encode("placed\n")),
      );
      expect(put.status).toBe(200);
      expect((await archive(holderName, "/workspace/placed.txt")).entry?.content).toBe("placed\n");

      // Written by a container that then exits: still there.
      expect(await runInWorkspace(id, "echo ran > /workspace/ran.txt")).toBe(0);
      expect((await archive(holderName, "/workspace/ran.txt")).entry?.content).toBe("ran\n");
      expect((await archive(holderName, "/workspace/placed.txt")).entry?.content).toBe("placed\n");

      await backend.stopSandbox(id);
      expect(await listByRun(id)).toEqual([]);
      expect(await exists("networks", `appstrate-exec-${id}`)).toBe(false);
      expect(await exists("volumes", volume)).toBe(false);
    },
    TIMEOUT,
  );

  it(
    "the workspace volume is mounted nosuid and nodev wherever it is mounted, and still runs scripts",
    async () => {
      const id = `run_sbx_e2e_${suffix}_flags`;
      await backend.startSandbox(spec(id, true));

      const mountHas = (flag: string) =>
        `grep " /workspace " /proc/mounts | grep -q "[ ,]${flag},"`;
      expect(await runInWorkspace(id, mountHas("nosuid"))).toBe(0);
      expect(await runInWorkspace(id, mountHas("nodev"))).toBe(0);
      expect(await runInWorkspace(id, mountHas("noexec"))).not.toBe(0);
      // Even root with CAP_MKNOD gets a device node it cannot use.
      expect(
        await runInWorkspace(
          id,
          "mknod -m 666 /workspace/dev0 c 1 3 && ! sh -c 'echo x > /workspace/dev0' 2>/dev/null",
          "0",
        ),
      ).toBe(0);
      expect(
        await runInWorkspace(
          id,
          "printf '#!/bin/sh\\nexit 7\\n' > /workspace/s.sh && chmod 755 /workspace/s.sh && /workspace/s.sh",
        ),
      ).toBe(7);
    },
    TIMEOUT,
  );

  it(
    "the workspace's size cap holds with the pin in place",
    async () => {
      const previous = process.env.WORKSPACE_TMPFS_SIZE_MB;
      process.env.WORKSPACE_TMPFS_SIZE_MB = "1";
      _resetCacheForTesting();
      try {
        const id = `run_sbx_e2e_${suffix}_cap`;
        await backend.startSandbox(spec(id, true));
        const holderName = `appstrate-workspace-holder-${id}`;

        // A mounting container writing past the cap is stopped at it.
        expect(
          await runInWorkspace(id, "dd if=/dev/zero of=/workspace/big bs=1M count=2 2>/dev/null"),
        ).not.toBe(0);
        expect(await runInWorkspace(id, "rm /workspace/big")).toBe(0);

        // The archive API refuses a write past the cap, and leaves the partial file.
        const put = await putArchive(
          holderName,
          "/workspace",
          tarOf("big.bin", new Uint8Array(2 * 1024 * 1024)),
        );
        expect(put.status).toBe(500);
        expect(put.message).toContain("no space left on device");
        // The engine answered before reading the whole body: on OrbStack the next
        // request on that connection fails (502), so one is spent here.
        await engine("/_ping").catch(() => undefined);
        expect(await runInWorkspace(id, "test $(stat -c %s /workspace/big.bin) -lt 2097152")).toBe(
          0,
        );
      } finally {
        if (previous === undefined) delete process.env.WORKSPACE_TMPFS_SIZE_MB;
        else process.env.WORKSPACE_TMPFS_SIZE_MB = previous;
        _resetCacheForTesting();
      }
    },
    TIMEOUT,
  );

  it(
    "the host stops a sandbox past its recorded deadline, a running sidecar included, and leaves a longer one",
    async () => {
      const expired = `run_sbx_e2e_${suffix}_expired`;
      const longer = `run_sbx_e2e_${suffix}_longer`;
      await backend.startSandbox(spec(expired, true, 600));
      await backend.startSandbox(spec(longer, true, 3600));
      const net = await engine(`/networks/appstrate-exec-${expired}`);
      expect(
        Number(
          ((await net.json()) as { Labels: Record<string, string> }).Labels["appstrate.deadline"],
        ),
      ).toBeGreaterThan(Date.now() / 1000 + 590);

      // A clock 661 s ahead (lifetime + 60 s margin + 1 s). The sidecar's own deadline is
      // ten minutes away on the real clock and it is running: only the host can stop it.
      const now = Date.now() + (600 + 61) * 1000;
      const sidecarStates = async (id: string) =>
        (await listByRun(id)).map((c) => c.State).filter((state) => state === "running");
      expect(await sidecarStates(expired)).toEqual(["running"]);
      // Scoped to this suite's ids: the engine may be shared.
      expect(await backend.expireSandboxes({ now, labels: [`appstrate.run=${expired}`] })).toBe(1);
      expect(await backend.expireSandboxes({ now, labels: [`appstrate.run=${longer}`] })).toBe(0);

      expect(await listByRun(expired)).toEqual([]);
      expect(await exists("networks", `appstrate-exec-${expired}`)).toBe(false);
      expect(await exists("volumes", `appstrate-ws-${expired}`)).toBe(false);
      expect(await sidecarStates(longer)).toEqual(["running"]);
      expect(await exists("networks", `appstrate-exec-${longer}`)).toBe(true);
      expect(await exists("volumes", `appstrate-ws-${longer}`)).toBe(true);
    },
    TIMEOUT,
  );

  it(
    "stopping an id with nothing on the engine is a no-op",
    async () => {
      const id = `run_sbx_e2e_${suffix}_unknown`;
      await backend.stopSandbox(id);
      expect(await listByRun(id)).toEqual([]);
      expect(await exists("networks", `appstrate-exec-${id}`)).toBe(false);
      expect(await exists("volumes", `appstrate-ws-${id}`)).toBe(false);
    },
    TIMEOUT,
  );
});

describe.skipIf(!RUN)("the sandbox reconciler on a real engine", () => {
  it(
    "stops the sandbox of a run finished past the grace, and leaves an id the database does not know",
    async () => {
      getTestApp();
      await truncateAll();
      const ctx = await createTestContext({
        email: "reconcile@test.dev",
        orgSlug: "reconcile-org",
      });
      const packageId = "@test/reconcile-agent";
      await seedPackage({ orgId: ctx.orgId, id: packageId, type: "agent" });
      const finished = `run_sbx_e2e_${suffix}_finished`;
      const unknown = `run_sbx_e2e_${suffix}_not_in_db`;
      await db.insert(runs).values({
        id: finished,
        packageId,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        status: "failed",
        startedAt: new Date(Date.now() - 2 * SANDBOX_RECONCILE_GRACE_MS),
        completedAt: new Date(Date.now() - SANDBOX_RECONCILE_GRACE_MS - 60_000),
      });
      await backend.startSandbox(spec(finished, true));
      await backend.startSandbox(spec(unknown, false));
      expect(await backend.listSandboxes()).toEqual(expect.arrayContaining([finished, unknown]));

      expect(await reconcileSandboxes(backend)).toBe(1);

      expect(await listByRun(finished)).toEqual([]);
      expect(await exists("networks", `appstrate-exec-${finished}`)).toBe(false);
      expect(await exists("volumes", `appstrate-ws-${finished}`)).toBe(false);
      expect((await listByRun(unknown)).map((c) => c.State)).toEqual(["running"]);
      expect(await backend.listSandboxes()).not.toContain(finished);

      await backend.stopSandbox(unknown);
      expect(await listByRun(unknown)).toEqual([]);
    },
    TIMEOUT,
  );
});
