// SPDX-License-Identifier: Apache-2.0

/**
 * Shared no-KVM fixture for the FirecrackerOrchestrator unit tests: the env
 * save/restore hooks, a ready (initialization-gate-bypassed) orchestrator
 * factory, and the Reflect accessors into the orchestrator's private state.
 * Shared by firecracker-orchestrator / -lifecycle / sandbox-idempotency /
 * console-archive.
 *
 * The real `boot` needs Linux, KVM and mkfs, so tests that only need a
 * sandbox's host resources (run dir, subnet index, TAP, state file, `vms`
 * record) go through {@link allocateSandbox}, which runs the engine's own
 * `allocate` and stops before any VMM is spawned.
 */

import { afterAll, afterEach, beforeEach } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _resetFirecrackerEnvCacheForTesting as _resetCacheForTesting } from "../../runner/host-env.ts";
import { FirecrackerOrchestrator, type FirecrackerOrchestratorDeps } from "../../orchestrator.ts";
import type { HostExec } from "../../host-net.ts";
import type { SandboxStartSpec } from "@appstrate/core/platform-types";

/**
 * Registers the direct-spawn env fixture at module scope: a fresh
 * FIRECRACKER_DATA_DIR per test (JAILER=off, env cache reset) with
 * save/restore in afterAll. `onDataDir` receives the fresh data dir each
 * `beforeEach` for tests that reference it directly.
 *
 * Direct-spawn is the contract these files pin; jail-mode sandbox shapes
 * have their own (short-data-dir) coverage in firecracker-orchestrator.test.ts.
 */
export function installFirecrackerDataDir(
  prefix: string,
  onDataDir?: (dataDir: string) => void,
): void {
  const ORIGINAL_DATA_DIR = process.env.FIRECRACKER_DATA_DIR;
  const ORIGINAL_JAILER = process.env.FIRECRACKER_JAILER;
  let dataDir: string;

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), prefix));
    process.env.FIRECRACKER_DATA_DIR = dataDir;
    process.env.FIRECRACKER_JAILER = "off";
    _resetCacheForTesting();
    onDataDir?.(dataDir);
  });

  afterEach(async () => {
    await rm(dataDir, { recursive: true, force: true });
  });

  afterAll(() => {
    if (ORIGINAL_DATA_DIR === undefined) delete process.env.FIRECRACKER_DATA_DIR;
    else process.env.FIRECRACKER_DATA_DIR = ORIGINAL_DATA_DIR;
    if (ORIGINAL_JAILER === undefined) delete process.env.FIRECRACKER_JAILER;
    else process.env.FIRECRACKER_JAILER = ORIGINAL_JAILER;
    _resetCacheForTesting();
  });
}

/**
 * A FirecrackerOrchestrator with the initialization gate bypassed (the real
 * initialize() needs Linux + KVM + built artifacts). Everything past the gate
 * is host-command driven and fully faked.
 */
export function readyOrchestrator(
  exec: HostExec,
  deps: Omit<FirecrackerOrchestratorDeps, "hostExec"> = {},
): FirecrackerOrchestrator {
  // `sigtermGraceSeconds: 0` by default — a unit test must never wait out the
  // real SIGTERM grace, or blow bun's 5s per-test timeout. Pass an explicit
  // value to exercise the wait.
  const orch = new FirecrackerOrchestrator({ sigtermGraceSeconds: 0, hostExec: exec, ...deps });
  Reflect.set(orch, "initialized", true);
  return orch;
}

/**
 * The allocator's reserved-index set — the actual accounting, read directly
 * rather than inferred from which index the next run draws.
 */
export function reservedIndexes(orch: FirecrackerOrchestrator): Set<number> {
  const allocator = Reflect.get(orch, "allocator") as object;
  return Reflect.get(allocator, "inUse") as Set<number>;
}

/** The orchestrator's private per-sandbox record map, via the Reflect precedent. */
export function vmsOf<T = unknown>(orch: FirecrackerOrchestrator): Map<string, T> {
  return Reflect.get(orch, "vms") as Map<string, T>;
}

/** Live VM count (size of the private record map). */
export function vmCount(orch: FirecrackerOrchestrator): number {
  return vmsOf(orch).size;
}

/**
 * Runs the engine's private `allocate(id)` — the id and admission guards, run
 * dir, subnet index, TAP and pre-spawn state file — and returns the resulting
 * private VmRecord (`proc: null`: nothing booted). `startSandbox` is
 * `allocate` followed by `boot`; this is the part that needs no KVM.
 */
export async function allocateSandbox<T = unknown>(
  orch: FirecrackerOrchestrator,
  id: string,
): Promise<T> {
  const allocate = Reflect.get(orch, "allocate") as (this: unknown, id: string) => Promise<T>;
  return allocate.call(orch, id);
}

/** The smallest valid start spec for `id` — enough to reach the engine's guards. */
export function minimalStartSpec(id: string): SandboxStartSpec {
  return {
    id,
    sidecar: { runToken: "t" } as never,
    workspace: false,
    resources: null,
    maxLifetimeSeconds: 60,
  };
}
