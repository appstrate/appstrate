// SPDX-License-Identifier: Apache-2.0

/**
 * The sandbox reconciler stops, by id, the backend's sandboxes whose run this database records as
 * terminal for longer than the grace, and nothing else: a run inside the grace, a pending or
 * running run, an id the database does not know (another platform's run, a connect login) are
 * left alone. A failed stop does not keep the others from stopping and is retried next pass.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { db } from "@appstrate/db/client";
import { runs } from "@appstrate/db/schema";
import { terminalRunStatusValues, type RunStatus } from "@appstrate/core/run-status";
import type { SandboxBackend } from "@appstrate/core/platform-types";
import { startPeriodicJob, stopPeriodicJobs } from "../../../src/lib/periodic-job.ts";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedPackage } from "../../helpers/seed.ts";
import {
  SANDBOX_RECONCILE_GRACE_MS,
  reconcileSandboxes,
  sandboxReconcilerJob,
} from "../../../src/services/orchestrator/sandbox-reconciler.ts";

getTestApp();

const PACKAGE_ID = "@test/sandbox-reconciler-agent";
const NOW = Date.now();
const LONG_AGO = new Date(NOW - SANDBOX_RECONCILE_GRACE_MS - 60_000);
const JUST_NOW = new Date(NOW - 30_000);

/** A backend whose running sandboxes are `running`; a stop of an id in `failing` throws. */
interface FakeBackend extends SandboxBackend {
  running: Set<string>;
  failing: Set<string>;
  stops: string[];
}

function fakeBackend(ids: string[]): FakeBackend {
  const backend: FakeBackend = {
    running: new Set(ids),
    failing: new Set(),
    stops: [],
    initialize: async () => {},
    shutdown: async () => {},
    cleanupOrphans: async () => ({ sandboxes: 0, workspaces: 0 }),
    startSandbox: async () => {
      throw new Error("not used here");
    },
    stopSandbox: async (id) => {
      backend.stops.push(id);
      if (backend.failing.has(id)) throw new Error("engine refused the stop");
      backend.running.delete(id);
    },
    listSandboxes: async () => [...backend.running],
  };
  return backend;
}

let ctx: TestContext;

async function seedRun(status: RunStatus, completedAt: Date | null): Promise<string> {
  const id = `run_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  await db.insert(runs).values({
    id,
    packageId: PACKAGE_ID,
    orgId: ctx.orgId,
    spaceId: ctx.defaultSpaceId,
    status,
    startedAt: new Date(NOW - 2 * SANDBOX_RECONCILE_GRACE_MS),
    completedAt,
  });
  return id;
}

beforeEach(async () => {
  await truncateAll();
  ctx = await createTestContext({ email: "reconciler@test.dev", orgSlug: "reconciler-org" });
  await seedPackage({ orgId: ctx.orgId, id: PACKAGE_ID, type: "agent" });
});

afterEach(async () => {
  await stopPeriodicJobs(5_000);
});

describe("reconcileSandboxes", () => {
  it("stops the sandbox of every run terminal for longer than the grace", async () => {
    const ids = await Promise.all(
      terminalRunStatusValues.map((status) => seedRun(status, LONG_AGO)),
    );
    const backend = fakeBackend(ids);

    expect(await reconcileSandboxes(backend, { now: NOW })).toBe(ids.length);
    expect([...backend.stops].sort()).toEqual([...ids].sort());
    expect(backend.running.size).toBe(0);
  });

  it("leaves a run inside the grace, a pending or running run, and an id the database does not know", async () => {
    const recent = await seedRun("failed", JUST_NOW);
    const pending = await seedRun("pending", null);
    // A completion time on an active row would be stale: the status alone decides.
    const running = await seedRun("running", LONG_AGO);
    const old = await seedRun("success", LONG_AGO);
    const unknown = "run_from_another_platform";
    const connectLogin = "connect_0123456789abcdef01234567";
    const backend = fakeBackend([recent, pending, running, old, unknown, connectLogin]);

    expect(await reconcileSandboxes(backend, { now: NOW })).toBe(1);
    expect(backend.stops).toEqual([old]);
    expect([...backend.running].sort()).toEqual(
      [recent, pending, running, unknown, connectLogin].sort(),
    );
  });

  it("stops the others when one stop fails, and retries the failed one next pass", async () => {
    const ids = await Promise.all([1, 2, 3].map(() => seedRun("failed", LONG_AGO)));
    const backend = fakeBackend(ids);
    backend.failing.add(ids[1]!);

    expect(await reconcileSandboxes(backend, { now: NOW })).toBe(3);
    expect([...backend.running]).toEqual([ids[1]!]);

    backend.failing.clear();
    expect(await reconcileSandboxes(backend, { now: NOW })).toBe(1);
    expect(backend.stops.filter((id) => id === ids[1])).toHaveLength(2);
    expect(backend.running.size).toBe(0);
  });

  it("does nothing and does not throw when the backend cannot list", async () => {
    await seedRun("failed", LONG_AGO);
    const backend = fakeBackend([]);
    backend.listSandboxes = async () => {
      throw new Error("engine unreachable");
    };

    expect(await reconcileSandboxes(backend, { now: NOW })).toBe(0);
    expect(backend.stops).toEqual([]);
  });

  it("bounds a listing that never settles", async () => {
    await seedRun("failed", LONG_AGO);
    const backend = fakeBackend([]);
    backend.listSandboxes = () => new Promise(() => {});

    const startedAt = Date.now();
    expect(await reconcileSandboxes(backend, { now: NOW, listTimeoutMs: 50 })).toBe(0);
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(backend.stops).toEqual([]);
  });

  it("starts no stop once its signal is aborted", async () => {
    const id = await seedRun("failed", LONG_AGO);
    const backend = fakeBackend([id]);

    expect(await reconcileSandboxes(backend, { now: NOW, stop: AbortSignal.abort() })).toBe(0);
    expect(backend.stops).toEqual([]);
  });
});

describe("sandboxReconcilerJob", () => {
  it("runs a pass at once", async () => {
    const id = await seedRun("failed", LONG_AGO);
    const backend = fakeBackend([id]);

    await startPeriodicJob(sandboxReconcilerJob(backend)!);
    for (let i = 0; i < 100 && backend.stops.length === 0; i++) await Bun.sleep(20);

    expect(backend.stops).toEqual([id]);
  });

  it("starts no stop once stopped, even in the pass in flight", async () => {
    const id = await seedRun("failed", LONG_AGO);
    const backend = fakeBackend([id]);

    await startPeriodicJob(sandboxReconcilerJob(backend)!);
    await stopPeriodicJobs(5_000);

    expect(backend.stops).toEqual([]);
    expect([...backend.running]).toEqual([id]);
  });

  it("is no job on an instance with no sandbox backend", () => {
    expect(sandboxReconcilerJob(null)).toBeNull();
  });
});
