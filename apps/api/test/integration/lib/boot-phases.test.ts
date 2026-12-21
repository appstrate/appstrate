// SPDX-License-Identifier: Apache-2.0

/**
 * The two post-bind boot phases that run after `Server ready`, against a real
 * database: `bootRunCapacity()` lifts the launch refusal only once the orphan
 * pass and the sandbox backend's first `initialize()` are both done, then starts
 * the sandbox reconciler, and `bootHousekeeping()` resolves with its workers
 * started.
 */

import { describe, it, expect, afterAll, beforeAll } from "bun:test";
import { bootHousekeeping, bootRunCapacity } from "../../../src/lib/boot.ts";
import {
  _resetAgentRuntimeReadinessForTesting,
  _resetRunCapacityReadyForTesting,
  assertRunCapacityReady,
  markRunCapacityReady,
} from "../../../src/services/orchestrator/agent-runtime-readiness.ts";
import { shutdownScheduleWorker } from "../../../src/services/scheduler.ts";
import { shutdownInlineCompactionWorker } from "../../../src/services/inline-compaction.ts";
import { stopRunWatchdog } from "../../../src/services/run-watchdog.ts";
import { stopRuntimeImageWarmer } from "../../../src/services/orchestrator/runtime-image-warmer.ts";
import { stopSandboxReconciler } from "../../../src/services/orchestrator/sandbox-reconciler.ts";
import { shutdownConnectionCallsRetentionWorker } from "../../../src/services/connection-calls-retention.ts";
import { shutdownPersonalSpaceSweeperWorker } from "../../../src/services/personal-space-sweeper.ts";
import { shutdownPairingCleanupWorker } from "../../../src/services/model-providers/pairing-cleanup-worker.ts";
import { stopUploadGc } from "../../../src/services/uploads.ts";
import { stopFileGc } from "../../../src/services/files.ts";
import { stopStorageDeletionWorker } from "../../../src/services/storage-deletion.ts";
import { truncateAll } from "../../helpers/db.ts";
import { _setSandboxBackendForTesting } from "../../../src/services/orchestrator/sandbox-backends.ts";

describe("boot phases after the port is bound", () => {
  beforeAll(() => truncateAll());

  afterAll(async () => {
    _setSandboxBackendForTesting(undefined);
    // Process-wide flags, shared with every later test file: put both back as
    // the preload left them (runtime not initialised, run capacity ready).
    _resetAgentRuntimeReadinessForTesting();
    markRunCapacityReady();
    stopRuntimeImageWarmer();
    await stopSandboxReconciler();
    stopUploadGc();
    stopFileGc();
    stopStorageDeletionWorker();
    await Promise.all([
      shutdownScheduleWorker(),
      shutdownInlineCompactionWorker(),
      stopRunWatchdog(),
      shutdownConnectionCallsRetentionWorker(),
      shutdownPersonalSpaceSweeperWorker(),
      shutdownPairingCleanupWorker(),
    ]);
  });

  it("bootRunCapacity() keeps refusing launches until the first initialize() ends", async () => {
    const calls: string[] = [];
    const initializeStarted = Promise.withResolvers<void>();
    const releaseInitialize = Promise.withResolvers<void>();
    _setSandboxBackendForTesting({
      async cleanupOrphans() {
        calls.push("cleanupOrphans");
        return { sandboxes: 0, workspaces: 0 };
      },
      async initialize() {
        calls.push("initialize");
        initializeStarted.resolve();
        await releaseInitialize.promise;
      },
      shutdown: async () => {},
      ensureImages: async () => {},
      startSandbox: async (spec) => ({ id: spec.id, controlUrl: "http://127.0.0.1:1" }),
      stopSandbox: async () => {},
      async listSandboxes() {
        calls.push("listSandboxes");
        return [];
      },
    });
    _resetRunCapacityReadyForTesting();

    const phase = bootRunCapacity();
    await initializeStarted.promise;
    // Orphan cleanup is over, the runtime is not initialised yet: still refused.
    expect(calls).toEqual(["cleanupOrphans", "initialize"]);
    expect(() => assertRunCapacityReady()).toThrow();

    releaseInitialize.resolve();
    await phase;
    expect(() => assertRunCapacityReady()).not.toThrow();
    // The sandbox reconciler's first pass comes after the backend's initialize().
    await stopSandboxReconciler();
    expect(calls).toEqual(["cleanupOrphans", "initialize", "listSandboxes"]);
  });

  it("bootHousekeeping() resolves on an empty database", async () => {
    await expect(bootHousekeeping()).resolves.toBeUndefined();
  });
});
