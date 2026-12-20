// SPDX-License-Identifier: Apache-2.0

/**
 * Process adapter — the privilege-drop admission gate.
 *
 * A runner spawned by this adapter is a plain child of the sidecar on the
 * same uid, so it can read the sidecar's environment (platform API key,
 * run token, proxy credentials, every connected integration's decrypted
 * tokens) out of `/proc/<sidecar-pid>/environ` — the transport's env
 * allowlist bounds what we hand the child, not what the child can reach.
 * The only thing that closes it is landing the runner on a different uid,
 * which needs the `APPSTRATE_RUNNER_EXEC` wrapper the Firecracker guest
 * supervisor supplies and host process mode has no portable way to
 * provide.
 *
 * Each runner also needs a uid of its own from the `APPSTRATE_RUNNER_UIDS`
 * pool, handed to the wrapper as its first argument.
 *
 * So the adapter refuses the spawn when the wrapper or the pool is missing.
 * These tests pin both halves: the refusal (and that it TELLS the operator
 * what to do), and that a supplied wrapper still spawns through the same
 * argv path, uid first.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtemp, rm, writeFile, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import type { RuntimeEgressContext } from "../integration-runtime-adapter.ts";
import type { IntegrationSpawnSpec } from "../integrations-boot.ts";
import { createHermeticProcessAdapter } from "./helpers/hermetic-process-adapter.ts";
import {
  FIXTURE_RUNNER_UIDS,
  FIXTURE_UID_ENV,
  installPassthroughRunnerExec,
} from "./helpers/runner-exec.ts";

const CONN_A = { id: "conn-a", label: "work", accountId: null };

function localSpec(): IntegrationSpawnSpec {
  return {
    integrationId: "@orga/third-party",
    namespace: "thirdparty",
    connection: CONN_A,
    sourceKind: "local",
    manifest: {
      name: "@orga/third-party",
      version: "1.0.0",
      server: { type: "bun", entry_point: "server.ts" },
    },
    spawnEnv: {},
  } as IntegrationSpawnSpec;
}

/** The JSON a runner wrote to `path` before exiting, waited for up to 2 s. */
async function readDump<T>(path: string): Promise<T> {
  const deadline = Date.now() + 2_000;
  for (;;) {
    try {
      return JSON.parse(await readFile(path, "utf8")) as T;
    } catch {
      if (Date.now() > deadline) throw new Error(`runner never flushed its dump at ${path}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  }
}

describe("process adapter — privilege-drop gate", () => {
  let bundleRoot: string;
  let previousRunnerExec: string | undefined;
  let previousRunnerUids: string | undefined;

  beforeEach(async () => {
    bundleRoot = await mkdtemp(join(tmpdir(), "appstrate-privdrop-"));
    await writeFile(join(bundleRoot, "server.ts"), "process.exit(0);\n");
    previousRunnerExec = process.env.APPSTRATE_RUNNER_EXEC;
    previousRunnerUids = process.env.APPSTRATE_RUNNER_UIDS;
  });

  afterEach(async () => {
    if (previousRunnerExec === undefined) delete process.env.APPSTRATE_RUNNER_EXEC;
    else process.env.APPSTRATE_RUNNER_EXEC = previousRunnerExec;
    if (previousRunnerUids === undefined) delete process.env.APPSTRATE_RUNNER_UIDS;
    else process.env.APPSTRATE_RUNNER_UIDS = previousRunnerUids;
    await rm(bundleRoot, { recursive: true, force: true });
  });

  it("refuses to spawn a local runner when no privilege-drop wrapper is configured", async () => {
    delete process.env.APPSTRATE_RUNNER_EXEC;
    const adapter = createHermeticProcessAdapter();
    await adapter.prepare("run-refuse");

    const spawn = adapter.spawn({
      runId: "run-refuse",
      spec: localSpec(),
      bundleRoot,
      egress: null,
      workspaceHandle: null,
      onStderrLine: () => {},
    });

    await expect(spawn).rejects.toThrow(/refusing to spawn/);
    // The message is the operator's only surface — it rides the integration's
    // `failed` error on `GET /integrations`, into the run's log. A refusal that
    // names nothing is the failure mode this repo keeps paying for, so pin
    // the parts that make it actionable: who was refused, why, what to do.
    // `.catch` widens to `Error | SpawnedIntegration`; the assertion above
    // already established this promise rejects, so narrow to the rejection.
    const error = (await spawn.catch((err: unknown) => err)) as Error;
    expect(error.message).toContain("@orga/third-party");
    expect(error.message).toContain("@orga/third-party: refusing");
    expect(error.message).toContain("APPSTRATE_RUNNER_EXEC");
    expect(error.message).toContain("SANDBOX_ADAPTER=docker");
    expect(error.message).toContain("SANDBOX_ADAPTER=firecracker");

    await adapter.shutdown();
  });

  it("refuses a wrapper that carries no setuid bit", async () => {
    // The gate was presence-only, so `APPSTRATE_RUNNER_EXEC=/usr/bin/env`
    // neutralised it silently and the sidecar handed its whole environ's
    // readability to third-party bytes while reporting a boundary. A file with
    // no setuid bit cannot change the child's uid whatever it does.
    const dir = await mkdtemp(join(tmpdir(), "appstrate-nosuid-"));
    const wrapper = join(dir, "runner-exec");
    await writeFile(wrapper, '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
    process.env.APPSTRATE_RUNNER_EXEC = wrapper;
    const adapter = createHermeticProcessAdapter();
    await adapter.prepare("run-nosuid");
    try {
      const spawn = adapter.spawn({
        runId: "run-nosuid",
        spec: localSpec(),
        bundleRoot,
        egress: null,
        workspaceHandle: null,
        onStderrLine: () => {},
      });
      await expect(spawn).rejects.toThrow(/setuid/);
      const error = (await spawn.catch((err: unknown) => err)) as Error;
      // Actionable: names the file it rejected and the remedies, like the
      // absent-wrapper refusal does.
      expect(error.message).toContain(wrapper);
      expect(error.message).toContain("SANDBOX_ADAPTER=docker");
    } finally {
      await adapter.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses a wrapper that does not exist", async () => {
    process.env.APPSTRATE_RUNNER_EXEC = join(bundleRoot, "no-such-wrapper");
    const adapter = createHermeticProcessAdapter();
    await adapter.prepare("run-missing");
    try {
      await expect(
        adapter.spawn({
          runId: "run-missing",
          spec: localSpec(),
          bundleRoot,
          egress: null,
          workspaceHandle: null,
          onStderrLine: () => {},
        }),
      ).rejects.toThrow(/refusing to spawn/);
    } finally {
      await adapter.shutdown();
    }
  });

  it("refuses a missing or malformed runner uid pool, even with a setuid wrapper", async () => {
    const wrapper = await installPassthroughRunnerExec();
    try {
      for (const pool of [
        undefined,
        "",
        "1100",
        "1100-",
        "abc-1163",
        "1100-1163-1200",
        "1163-1100",
      ]) {
        if (pool === undefined) delete process.env.APPSTRATE_RUNNER_UIDS;
        else process.env.APPSTRATE_RUNNER_UIDS = pool;
        const adapter = createHermeticProcessAdapter();
        await adapter.prepare("run-pool");
        const error = (await adapter
          .spawn({
            runId: "run-pool",
            spec: localSpec(),
            bundleRoot,
            egress: null,
            workspaceHandle: null,
            onStderrLine: () => {},
          })
          .then(
            () => null,
            (err: unknown) => err,
          )) as Error | null;
        expect(error?.message).toContain("refusing to spawn");
        expect(error?.message).toContain("APPSTRATE_RUNNER_UIDS");
        if (pool !== undefined) expect(error?.message).toContain(`"${pool}"`);
        expect(error?.message).toContain("SANDBOX_ADAPTER=firecracker");
        await adapter.shutdown();
      }
    } finally {
      await wrapper.restore();
    }
  });

  it("spawns through the wrapper when the supervisor supplied one", async () => {
    const wrapper = await installPassthroughRunnerExec();
    const adapter = createHermeticProcessAdapter();
    await adapter.prepare("run-allow");

    // The runner dumps its argv + env and exits: proof the wrapper exec'd
    // the planned `<interpreter> <entry>` argv rather than swallowing it.
    const dump = join(bundleRoot, "argv.json");
    await writeFile(
      join(bundleRoot, "server.ts"),
      `import {writeFileSync} from "node:fs"; writeFileSync(${JSON.stringify(dump)}, JSON.stringify({argv: process.argv, marker: process.env.MARKER, uid: process.env.${FIXTURE_UID_ENV}})); process.exit(0);\n`,
    );

    try {
      const spawned = await adapter.spawn({
        runId: "run-allow",
        spec: { ...localSpec(), spawnEnv: { MARKER: "handed-over" } },
        bundleRoot,
        egress: null,
        workspaceHandle: null,
        onStderrLine: () => {},
      });
      // SubprocessTransport defers the actual spawn to `.start()` (normally
      // called by the MCP Client during `connect`).
      await spawned.transport.start();

      const parsed = await readDump<{ argv: string[]; marker?: string; uid?: string }>(dump);
      // Compare on the bundle-relative tail: macOS resolves the tmpdir
      // through its `/private` symlink, so the absolute paths differ by
      // prefix even when they name the same file.
      expect(parsed.argv[1]).toEndWith(`${basename(bundleRoot)}/server.ts`);
      expect(parsed.marker).toBe("handed-over");
      // The wrapper was handed the pool's first uid ahead of the argv.
      expect(parsed.uid).toBe(String(FIXTURE_RUNNER_UIDS.first));

      await spawned.transport.close().catch(() => {});
      await adapter.shutdown();
    } finally {
      await wrapper.restore();
    }
  });

  it("puts a pi runner on its own uid's Python venv, and no other runtime", async () => {
    // The pi runner image's `ENV` (venv first on PATH, VIRTUAL_ENV) does not reach a guest
    // runner: without this the sandbox's `python3` is the system one, with none of the image's
    // libraries, and `pip install` is refused as externally managed.
    const wrapper = await installPassthroughRunnerExec();
    const previousVenvs = process.env.APPSTRATE_RUNNER_VENVS;
    process.env.APPSTRATE_RUNNER_VENVS = "/opt/agent-venvs";
    const adapter = createHermeticProcessAdapter();
    await adapter.prepare("run-venv");
    type EnvDump = { venv?: string; path?: string };
    const runnerEnv = async (runtime: "pi" | "bun"): Promise<EnvDump> => {
      const dump = join(bundleRoot, `${runtime}-env.json`);
      await writeFile(
        join(bundleRoot, `${runtime}.ts`),
        `import {writeFileSync} from "node:fs"; writeFileSync(${JSON.stringify(dump)}, JSON.stringify({venv: process.env.VIRTUAL_ENV, path: process.env.PATH})); process.exit(0);\n`,
      );
      const spec = localSpec();
      const spawned = await adapter.spawn({
        runId: "run-venv",
        spec: {
          ...spec,
          integrationId: `@orga/${runtime}-runner`,
          manifest: { ...spec.manifest, server: { type: runtime, entry_point: `${runtime}.ts` } },
        } as IntegrationSpawnSpec,
        bundleRoot,
        egress: null,
        workspaceHandle: null,
        onStderrLine: () => {},
      });
      await spawned.transport.start();
      const env = await readDump<EnvDump>(dump);
      await spawned.transport.close().catch(() => {});
      return env;
    };

    try {
      // One uid per spawn, in pool order: the pi runner takes the first.
      const venv = `/opt/agent-venvs/${FIXTURE_RUNNER_UIDS.first}`;
      expect(await runnerEnv("pi")).toEqual({
        venv,
        path: `${venv}/bin:${process.env.PATH}`,
      });
      expect(await runnerEnv("bun")).toEqual({ path: process.env.PATH });
      await adapter.shutdown();
    } finally {
      if (previousVenvs === undefined) delete process.env.APPSTRATE_RUNNER_VENVS;
      else process.env.APPSTRATE_RUNNER_VENVS = previousVenvs;
      await wrapper.restore();
    }
  });

  it("opens the bundle root and the run CA's directory to the runner uid only once admitted", async () => {
    // The run CA sits in a 0700 mkdtemp directory of its own, like `prepareRunCa`'s.
    const caDir = await mkdtemp(join(tmpdir(), "appstrate-privdrop-ca-"));
    const caCertHostPath = join(caDir, "ca.pem");
    await writeFile(caCertHostPath, "-----BEGIN CERTIFICATE-----\n", { mode: 0o444 });
    const egress: RuntimeEgressContext = {
      proxyUrl: "http://127.0.0.1:1",
      caCertHostPath,
      policy: {
        allowsAuthority: () => true,
        allowsUrl: () => true,
        skipsSsrfFloor: () => false,
        isSelf: () => false,
      },
    };
    const mode = async (path: string) => (await stat(path)).mode & 0o777;
    const spawnOnce = (adapter: ReturnType<typeof createHermeticProcessAdapter>) =>
      adapter.spawn({
        runId: "run-bundle-mode",
        spec: localSpec(),
        bundleRoot,
        egress,
        workspaceHandle: null,
        onStderrLine: () => {},
      });
    // `mkdtemp` makes the root 0700, like `extractBundle`'s.
    expect(await mode(bundleRoot)).toBe(0o700);
    expect(await mode(caDir)).toBe(0o700);

    delete process.env.APPSTRATE_RUNNER_EXEC;
    const refusing = createHermeticProcessAdapter();
    await refusing.prepare("run-bundle-mode");
    await expect(spawnOnce(refusing)).rejects.toThrow(/refusing to spawn/);
    await refusing.shutdown();
    expect(await mode(bundleRoot)).toBe(0o700);
    expect(await mode(caDir)).toBe(0o700);

    const wrapper = await installPassthroughRunnerExec();
    const adapter = createHermeticProcessAdapter();
    await adapter.prepare("run-bundle-mode");
    try {
      // SubprocessTransport spawns on `start()`, so nothing is launched here.
      await spawnOnce(adapter);
      expect(await mode(bundleRoot)).toBe(0o755);
      expect(await mode(caDir)).toBe(0o755);
    } finally {
      await adapter.shutdown();
      await wrapper.restore();
      await rm(caDir, { recursive: true, force: true });
    }
  });
});
