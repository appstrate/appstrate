// SPDX-License-Identifier: Apache-2.0

/**
 * Workspace propagation across runtime adapters.
 *
 * The process adapter sets `APPSTRATE_WORKSPACE` on the spawned
 * subprocess's env when both the spec opts in (`workspaceMount`) AND
 * the sandbox backend supplies a directory handle. Mismatches
 * are surfaced as a warning, not a hard failure — the integration
 * still spawns, just without workspace access. Exactly when it sets the
 * variable, it passes `--workspace` to the exec wrapper, whose `workspace`
 * group is what opens the directory to the runner's uid in the guest.
 *
 * The docker adapter test path is exercised end-to-end in
 * `apps/api/test/integration/services/docker-api.test.ts`
 * (volume + chown + bind mount). This module unit-tests the host
 * side that determines what env vars + mount flags the adapter
 * emits, which is the only piece the sidecar can hand-stub without
 * touching Docker.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { mkdtemp, mkdir, rm, stat, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { WORKSPACE_ENV_VAR } from "../integration-runtime-adapter.ts";
import type { IntegrationSpawnSpec } from "../integrations-boot.ts";
import { createHermeticProcessAdapter } from "./helpers/hermetic-process-adapter.ts";
import {
  FIXTURE_OWNED_ENV,
  FIXTURE_WORKSPACE_ENV,
  installPassthroughRunnerExec,
  type PassthroughRunnerExec,
} from "./helpers/runner-exec.ts";

const CONN_A = { id: "conn-a", label: "work", accountId: null };

/**
 * Poll until the spawned env-dump-and-exit script has flushed its output
 * (every 10ms, 2s budget) — deterministic replacement for a fixed sleep.
 * A partially-written file fails JSON.parse and is retried.
 */
async function readEnvDump(path: string): Promise<Record<string, string>> {
  const deadline = Date.now() + 2_000;
  for (;;) {
    try {
      return JSON.parse(await readFile(path, "utf8")) as Record<string, string>;
    } catch {
      if (Date.now() > deadline) throw new Error("env dump never flushed");
      await new Promise((r) => setTimeout(r, 10));
    }
  }
}

function baseSpec(extra: Partial<IntegrationSpawnSpec> = {}): IntegrationSpawnSpec {
  return {
    integrationId: "@orga/test",
    namespace: "orga__test",
    connection: CONN_A,
    sourceKind: "local",
    manifest: {
      name: "@orga/test",
      version: "0.1.0",
      server: { type: "bun", entry_point: "server.ts" },
    },
    spawnEnv: {},
    ...extra,
  };
}

describe("process adapter — workspace env propagation", () => {
  let bundleRoot: string;
  let workspacePath: string;
  // The adapter refuses to spawn without a privilege-drop wrapper; these
  // tests need a real subprocess to read its env back, so they stand one in.
  let runnerExec: PassthroughRunnerExec;

  beforeAll(async () => {
    runnerExec = await installPassthroughRunnerExec();
  });

  afterAll(async () => {
    await runnerExec.restore();
  });

  beforeEach(async () => {
    bundleRoot = await mkdtemp(join(tmpdir(), "appstrate-bundle-"));
    workspacePath = await mkdtemp(join(tmpdir(), "appstrate-ws-test-"));
    // Bundle entry — a no-op script. The subprocess transport just
    // needs the file to exist so `node server.js` doesn't ENOENT.
    await mkdir(join(bundleRoot), { recursive: true });
    await writeFile(join(bundleRoot, "server.ts"), "process.exit(0);\n");
  });

  it("sets APPSTRATE_WORKSPACE when spec.workspaceMount + directory handle are both present", async () => {
    const adapter = createHermeticProcessAdapter();
    await adapter.prepare("run-1");

    // Capture the env the subprocess would see. We can't easily
    // introspect the spawned Bun subprocess from here, so we proxy
    // through a fake spawn by reading the subprocess's first action:
    // dump its env to a file. The spawned script writes the env to
    // disk and exits immediately.
    const envFile = join(bundleRoot, "env.dump");
    await writeFile(
      join(bundleRoot, "server.ts"),
      `import {writeFileSync} from "node:fs"; writeFileSync(${JSON.stringify(envFile)}, JSON.stringify(process.env)); process.exit(0);\n`,
    );

    const spawned = await adapter.spawn({
      runId: "run-1",
      spec: baseSpec({
        workspaceMount: { mount: "/workspace", access: "rw" },
      }),
      bundleRoot,
      egress: null,
      workspaceHandle: { kind: "directory", path: workspacePath },
      onStderrLine: () => {},
    });
    // SubprocessTransport defers spawn until `.start()` (which the
    // MCP Client normally calls during `connect`). The test bypasses
    // the MCP handshake — invoke `.start()` directly + wait for the
    // env-dump-and-exit script to flush.
    await spawned.transport.start();
    const dump = await readEnvDump(envFile);
    expect(dump[WORKSPACE_ENV_VAR]).toBe(workspacePath);
    // The wrapper was asked for the `workspace` group that opens /workspace.
    expect(dump[FIXTURE_WORKSPACE_ENV]).toBe("1");

    await spawned.transport.close().catch(() => {});
    await adapter.shutdown();
    await rm(bundleRoot, { recursive: true, force: true });
    await rm(workspacePath, { recursive: true, force: true });
  });

  // The sidecar, the agent and the runners share this filesystem on different uids: a
  // credential file is written owner-only, and the wrapper is asked to give it to the runner.
  it("writes delivery.files owner-only and hands each one to the wrapper with --own", async () => {
    const adapter = createHermeticProcessAdapter();
    await adapter.prepare("run-files");
    const envFile = join(bundleRoot, "env.dump");
    await writeFile(
      join(bundleRoot, "server.ts"),
      `import {writeFileSync} from "node:fs"; writeFileSync(${JSON.stringify(envFile)}, JSON.stringify(process.env)); process.exit(0);\n`,
    );
    const keyPath = join(workspacePath, "secrets", "key.pem");
    const certPath = join(workspacePath, "secrets", "cert.pem");
    const content_b64 = Buffer.from("secret").toString("base64");

    const spawned = await adapter.spawn({
      runId: "run-files",
      spec: baseSpec({
        fileMounts: {
          [keyPath]: { content_b64, mode: "0644" },
          [certPath]: { content_b64, mode: "0444" },
        },
      }),
      bundleRoot,
      egress: null,
      workspaceHandle: null,
      onStderrLine: () => {},
    });
    await spawned.transport.start();
    const dump = await readEnvDump(envFile);
    expect(dump[FIXTURE_OWNED_ENV]).toBe(`${keyPath}:${certPath}`);
    expect((await stat(keyPath)).mode & 0o777).toBe(0o600);
    expect((await stat(certPath)).mode & 0o777).toBe(0o400);

    await spawned.transport.close().catch(() => {});
    await adapter.shutdown();
    await rm(bundleRoot, { recursive: true, force: true });
    await rm(workspacePath, { recursive: true, force: true });
  });

  // The runner sees the workspace at the handle's path: a credential file there would be the
  // model's to read, and the bundle there the model's to rewrite.
  it("refuses a runner whose credential file or code would land in the workspace, writing nothing", async () => {
    const adapter = createHermeticProcessAdapter();
    await adapter.prepare("run-overlap");
    const keyPath = join(workspacePath, "secrets", "key.pem");
    const content_b64 = Buffer.from("secret").toString("base64");
    await expect(
      adapter.spawn({
        runId: "run-overlap",
        spec: baseSpec({
          workspaceMount: { mount: "/workspace", access: "rw" },
          fileMounts: { [keyPath]: { content_b64, mode: "0400" } },
        }),
        bundleRoot,
        egress: null,
        workspaceHandle: { kind: "directory", path: workspacePath },
        onStderrLine: () => {},
      }),
    ).rejects.toThrow(`workspace mount "${workspacePath}" overlaps "${keyPath}"`);
    expect(await stat(keyPath).catch(() => null)).toBeNull();
    const nestedBundle = join(workspacePath, "bundle");
    await mkdir(nestedBundle);
    await expect(
      adapter.spawn({
        runId: "run-overlap",
        spec: baseSpec({ workspaceMount: { mount: "/workspace", access: "rw" } }),
        bundleRoot: nestedBundle,
        egress: null,
        workspaceHandle: { kind: "directory", path: workspacePath },
        onStderrLine: () => {},
      }),
    ).rejects.toThrow(`overlaps "${nestedBundle}"`);
    await adapter.shutdown();
    await rm(bundleRoot, { recursive: true, force: true });
    await rm(workspacePath, { recursive: true, force: true });
  });

  it("hands the wrapper no --own for a spec without delivery.files", async () => {
    const adapter = createHermeticProcessAdapter();
    await adapter.prepare("run-nofiles");
    const envFile = join(bundleRoot, "env.dump");
    await writeFile(
      join(bundleRoot, "server.ts"),
      `import {writeFileSync} from "node:fs"; writeFileSync(${JSON.stringify(envFile)}, JSON.stringify(process.env)); process.exit(0);\n`,
    );
    const spawned = await adapter.spawn({
      runId: "run-nofiles",
      spec: baseSpec(),
      bundleRoot,
      egress: null,
      workspaceHandle: null,
      onStderrLine: () => {},
    });
    await spawned.transport.start();
    expect((await readEnvDump(envFile))[FIXTURE_OWNED_ENV]).toBeUndefined();
    await spawned.transport.close().catch(() => {});
    await adapter.shutdown();
    await rm(bundleRoot, { recursive: true, force: true });
    await rm(workspacePath, { recursive: true, force: true });
  });

  it("omits APPSTRATE_WORKSPACE when spec opts in but the sandbox backend's handle is null", async () => {
    const adapter = createHermeticProcessAdapter();
    await adapter.prepare("run-2");

    const envFile = join(bundleRoot, "env.dump");
    await writeFile(
      join(bundleRoot, "server.ts"),
      `import {writeFileSync} from "node:fs"; writeFileSync(${JSON.stringify(envFile)}, JSON.stringify(process.env)); process.exit(0);\n`,
    );

    const spawned = await adapter.spawn({
      runId: "run-2",
      spec: baseSpec({
        workspaceMount: { mount: "/workspace", access: "rw" },
      }),
      bundleRoot,
      egress: null,
      workspaceHandle: null, // The sandbox backend carried no handle.
      onStderrLine: () => {},
    });
    await spawned.transport.start();
    const dump = await readEnvDump(envFile);
    expect(dump[WORKSPACE_ENV_VAR]).toBeUndefined();
    expect(dump[FIXTURE_WORKSPACE_ENV]).toBeUndefined();

    await spawned.transport.close().catch(() => {});
    await adapter.shutdown();
    await rm(bundleRoot, { recursive: true, force: true });
    await rm(workspacePath, { recursive: true, force: true });
  });

  it("omits APPSTRATE_WORKSPACE when spec didn't opt in (no workspaceMount)", async () => {
    const adapter = createHermeticProcessAdapter();
    await adapter.prepare("run-3");

    const envFile = join(bundleRoot, "env.dump");
    await writeFile(
      join(bundleRoot, "server.ts"),
      `import {writeFileSync} from "node:fs"; writeFileSync(${JSON.stringify(envFile)}, JSON.stringify(process.env)); process.exit(0);\n`,
    );

    const spawned = await adapter.spawn({
      runId: "run-3",
      spec: baseSpec(), // no workspaceMount
      bundleRoot,
      egress: null,
      workspaceHandle: { kind: "directory", path: workspacePath },
      onStderrLine: () => {},
    });
    await spawned.transport.start();
    const dump = await readEnvDump(envFile);
    expect(dump[WORKSPACE_ENV_VAR]).toBeUndefined();
    expect(dump[FIXTURE_WORKSPACE_ENV]).toBeUndefined();

    await spawned.transport.close().catch(() => {});
    await adapter.shutdown();
    await rm(bundleRoot, { recursive: true, force: true });
    await rm(workspacePath, { recursive: true, force: true });
  });
});
