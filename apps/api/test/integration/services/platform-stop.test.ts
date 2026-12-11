// SPDX-License-Identifier: Apache-2.0

/**
 * What a stopping platform process does about the loops it hosts: the runs still hosted or
 * queued when the shutdown wait ends are finalised as failed with the one dedicated error, a run
 * that ended meanwhile is left as it ended, and the sandbox backend is shut down only after.
 * The boot orphan pass writes the same error. The shutdown gate lets through a hosted loop's
 * model call and nothing else.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { runs } from "@appstrate/db/schema";
import { encrypt } from "@appstrate/connect";
import { RUN_LLM_PROXY_MOUNT } from "@appstrate/runner-pi";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedPackage } from "../../helpers/seed.ts";
import {
  PLATFORM_STOPPED_RUN_ERROR,
  finalizeHostedRunsOnStop,
  finalizeOrphanRun,
  isHostedLoopInference,
} from "../../../src/services/run-loop/platform-stop.ts";
import {
  isHostedRun,
  listHostedRuns,
  registerHostedRun,
  trackRun,
  untrackRun,
} from "../../../src/services/run-tracker.ts";
import { createRunGate } from "../../../src/services/run-loop/run-gate.ts";
import { finalizeOrphanedRuns } from "../../../src/lib/boot.ts";
import { signRunToken } from "../../../src/lib/run-token.ts";
import { useFakeSandboxBackend } from "../../helpers/fake-sandbox.ts";

getTestApp();

const PACKAGE_ID = "@test/platform-stop-agent";

async function seedRun(
  ctx: TestContext,
  overrides: { status?: "pending" | "running" | "success"; lastHeartbeatAt?: Date } = {},
): Promise<string> {
  const runId = `run_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const terminal = overrides.status === "success";
  await db.insert(runs).values({
    id: runId,
    packageId: PACKAGE_ID,
    orgId: ctx.orgId,
    spaceId: ctx.defaultSpaceId,
    status: overrides.status ?? "running",
    runOrigin: "platform",
    sinkSecretEncrypted: encrypt("a".repeat(43)),
    sinkExpiresAt: new Date(Date.now() + 3600_000),
    sinkClosedAt: terminal ? new Date() : null,
    startedAt: new Date(),
    lastHeartbeatAt: overrides.lastHeartbeatAt ?? new Date(),
    tokenUsage: { input_tokens: 100, output_tokens: 50 } as unknown as Record<string, number>,
  });
  return runId;
}

async function readRun(runId: string) {
  const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
  return row!;
}

describe("platform stop — hosted and queued runs", () => {
  let ctx: TestContext;
  const unregister: Array<() => void> = [];

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ email: "stop@test.dev", orgSlug: "stop-org" });
    await seedPackage({ orgId: ctx.orgId, id: PACKAGE_ID, type: "agent" });
  });

  afterEach(() => {
    for (const done of unregister.splice(0)) done();
  });

  function host(runId: string): AbortController {
    unregister.push(registerHostedRun(runId), () => untrackRun(runId));
    return trackRun(runId);
  }

  it("finalises hosted and queued runs with the dedicated error, leaves terminal runs, then stops the backend", async () => {
    const hostedId = await seedRun(ctx);
    const queuedId = await seedRun(ctx, { status: "pending" });
    const endedId = await seedRun(ctx, { status: "success" });
    const outsiderId = await seedRun(ctx);
    const hostedSignal = host(hostedId).signal;
    host(endedId);
    const endedBefore = await readRun(endedId);

    const events: string[] = [];
    const count = await finalizeHostedRunsOnStop({
      queuedRuns: () => [queuedId],
      stopSandbox: async (runId) => events.push(`sandbox:${runId}`),
      shutdownBackend: async () => {
        // Every run is already terminal when the backend goes.
        events.push(
          `backend:${(await readRun(hostedId)).status}:${(await readRun(queuedId)).status}`,
        );
      },
    });

    expect(count).toEqual({ finalized: 3, unstopped: [] });
    for (const runId of [hostedId, queuedId]) {
      const row = await readRun(runId);
      expect(row.status).toBe("failed");
      expect(row.error).toBe(PLATFORM_STOPPED_RUN_ERROR);
      expect(row.sinkClosedAt).not.toBeNull();
    }
    const ended = await readRun(endedId);
    expect(ended.status).toBe("success");
    expect(ended.error).toBe(endedBefore.error);
    expect(ended.sinkClosedAt?.getTime()).toBe(endedBefore.sinkClosedAt?.getTime());
    expect((await readRun(outsiderId)).status).toBe("running");

    expect(hostedSignal.aborted).toBe(true);
    expect(events.at(-1)).toBe("backend:failed:failed");
    expect(events.slice(0, -1).sort()).toEqual(
      [hostedId, queuedId, endedId].map((id) => `sandbox:${id}`).sort(),
    );
  });

  it("finalises a launch reaching the gate after the stop took its list, without queueing it", async () => {
    const gate = createRunGate({ max: () => 1, beatIntervalMs: 10 });
    const running = await gate.acquire("run_other", new AbortController().signal);
    const queuedId = await seedRun(ctx, { status: "pending" });
    const queued = gate.acquire(queuedId, host(queuedId).signal);
    while (gate.queuedRuns().length === 0) await Bun.sleep(5);
    gate.close();

    await finalizeHostedRunsOnStop({
      hostedRuns: () => [],
      queuedRuns: () => gate.seal(),
      stopSandbox: async () => {},
      shutdownBackend: async () => {},
    });
    await expect(queued).rejects.toBeDefined();
    running.release();

    // The POST passed the shutdown gate before it closed and reaches the run gate only now.
    const lateId = await seedRun(ctx, { status: "pending" });
    const lateSignal = host(lateId).signal;
    await expect(gate.acquire(lateId, lateSignal)).rejects.toBeDefined();

    for (const runId of [queuedId, lateId]) {
      const row = await readRun(runId);
      expect(row.status).toBe("failed");
      expect(row.error).toBe(PLATFORM_STOPPED_RUN_ERROR);
    }
    expect(lateSignal.aborted).toBe(true);
    expect(gate.queuedRuns()).toEqual([]);
    expect(gate.stats()).toMatchObject({ active: 0, waiting: 0 });
  });

  it("shuts the backend down even when the finalisation outlives its budget", async () => {
    const order: string[] = [];
    const count = await finalizeHostedRunsOnStop({
      hostedRuns: () => ["run_stuck"],
      queuedRuns: () => [],
      finalize: () => new Promise(() => {}),
      abort: () => {},
      stopSandbox: async () => {},
      shutdownBackend: async () => {
        order.push("backend");
      },
      timeoutMs: 20,
    });
    expect(count).toEqual({ finalized: 0, unstopped: [] });
    expect(order).toEqual(["backend"]);
  });

  it("sends every run's sandbox stop at once, apart from the finalisation, and names the runs finalised unstopped", async () => {
    // 30 runs, a stop of 100 ms each and a finalisation as slow, under a 1 s budget: serial
    // behind six finalisations at a time, the stops would not all be sent in it.
    const runIds = Array.from({ length: 30 }, (_, i) => `run_${i}`);
    const stopped = new Set<string>();
    const report = await finalizeHostedRunsOnStop({
      hostedRuns: () => runIds,
      queuedRuns: () => [],
      finalize: () => Bun.sleep(100),
      abort: () => {},
      stopSandbox: async (runId) => {
        if (runId === "run_7") return new Promise(() => {});
        await Bun.sleep(100);
        stopped.add(runId);
      },
      shutdownBackend: async () => {},
      timeoutMs: 1_000,
    });
    expect(stopped.size).toBe(29);
    expect(report).toEqual({ finalized: 30, unstopped: ["run_7"] });
  });

  it("keeps going when one run's finalisation throws", async () => {
    const finalized: string[] = [];
    const count = await finalizeHostedRunsOnStop({
      hostedRuns: () => ["run_bad", "run_good"],
      queuedRuns: () => ["run_good"],
      finalize: async (runId) => {
        if (runId === "run_bad") throw new Error("boom");
        finalized.push(runId);
      },
      abort: () => {},
      stopSandbox: async () => {},
      shutdownBackend: async () => {},
    });
    expect(count).toEqual({ finalized: 1, unstopped: [] });
    expect(finalized).toEqual(["run_good"]);
  });

  it("the registry's unregister is idempotent", () => {
    const done = registerHostedRun("run_reg");
    expect(isHostedRun("run_reg")).toBe(true);
    expect(listHostedRuns()).toContain("run_reg");
    done();
    done();
    expect(isHostedRun("run_reg")).toBe(false);
  });
});

describe("boot orphan pass", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ email: "orphan@test.dev", orgSlug: "orphan-org" });
    await seedPackage({ orgId: ctx.orgId, id: PACKAGE_ID, type: "agent" });
  });

  it("stops the orphan's sandbox and finalises with the same error as the platform stop", async () => {
    const sandbox = useFakeSandboxBackend();
    try {
      const orphanId = await seedRun(ctx, { lastHeartbeatAt: new Date(Date.now() - 3600_000) });
      const liveId = await seedRun(ctx);

      const count = await finalizeOrphanedRuns();

      expect(count).toBe(1);
      expect(sandbox.stops).toEqual([orphanId]);
      const orphan = await readRun(orphanId);
      expect(orphan.status).toBe("failed");
      expect(orphan.error).toBe(PLATFORM_STOPPED_RUN_ERROR);
      expect((await readRun(liveId)).status).toBe("running");
    } finally {
      sandbox.close();
    }
  });

  it("still finalises the orphans of an instance without a sandbox backend", async () => {
    const orphanId = await seedRun(ctx, { lastHeartbeatAt: new Date(Date.now() - 3600_000) });

    expect(await finalizeOrphanedRuns()).toBe(1);

    const orphan = await readRun(orphanId);
    expect(orphan.status).toBe("failed");
    expect(orphan.error).toBe(PLATFORM_STOPPED_RUN_ERROR);
  });
});

describe("finalizeOrphanRun", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ email: "orphan-one@test.dev", orgSlug: "orphan-one-org" });
    await seedPackage({ orgId: ctx.orgId, id: PACKAGE_ID, type: "agent" });
  });

  it("stops the run's sandbox by id before failing it with the platform-stop error", async () => {
    const sandbox = useFakeSandboxBackend();
    const finalisedAtStop: string[] = [];
    const stopSandbox = sandbox.backend.stopSandbox.bind(sandbox.backend);
    sandbox.backend.stopSandbox = async (id) => {
      finalisedAtStop.push((await readRun(id)).status);
      return stopSandbox(id);
    };
    try {
      const runId = await seedRun(ctx);

      await finalizeOrphanRun(runId);

      expect(sandbox.stops).toEqual([runId]);
      expect(finalisedAtStop).toEqual(["running"]);
      const row = await readRun(runId);
      expect(row.status).toBe("failed");
      expect(row.error).toBe(PLATFORM_STOPPED_RUN_ERROR);
    } finally {
      sandbox.close();
    }
  });
});

describe("shutdown gate exemption", () => {
  const path = `${RUN_LLM_PROXY_MOUNT}/anthropic/v1/messages`;
  let done: () => void = () => {};

  afterEach(() => done());

  it("lets through a hosted loop's model call", () => {
    done = registerHostedRun("run_hosted_loop");
    expect(isHostedLoopInference("POST", path, `Bearer ${signRunToken("run_hosted_loop")}`)).toBe(
      true,
    );
  });

  it("lets nothing else through", () => {
    done = registerHostedRun("run_hosted_loop");
    const token = `Bearer ${signRunToken("run_hosted_loop")}`;
    // A run this process does not host (a container run, another instance's loop).
    expect(isHostedLoopInference("POST", path, `Bearer ${signRunToken("run_elsewhere")}`)).toBe(
      false,
    );
    // Another mutating route, with the hosted loop's own token.
    expect(isHostedLoopInference("POST", "/api/runs/run_hosted_loop/events", token)).toBe(false);
    expect(isHostedLoopInference("POST", `${RUN_LLM_PROXY_MOUNT}-other/x`, token)).toBe(false);
    expect(isHostedLoopInference("DELETE", path, token)).toBe(false);
    // A token that does not verify, or none.
    expect(isHostedLoopInference("POST", path, `Bearer run_hosted_loop.forged`)).toBe(false);
    expect(isHostedLoopInference("POST", path, undefined)).toBe(false);
    expect(isHostedLoopInference("POST", path, "Basic abc")).toBe(false);
  });
});
