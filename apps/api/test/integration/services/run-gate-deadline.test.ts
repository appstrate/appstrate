// SPDX-License-Identifier: Apache-2.0

/**
 * Waiting for capacity is not booting, and it is bounded: the gate fails a run still queued at
 * the bound with its own error, the watchdog does not beat it to a different one while the
 * process lives, the boot deadline runs from the grant, and a run that never reports after the
 * grant is still failed at that deadline.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { runs } from "@appstrate/db/schema";
import { encrypt } from "@appstrate/connect";
import { getEnv } from "@appstrate/env";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedPackage } from "../../helpers/seed.ts";
import { createRunGate } from "../../../src/services/run-loop/run-gate.ts";
import { RUN_CAPACITY_TIMEOUT_ERROR } from "../../../src/services/run-loop/platform-stop.ts";
import { runWatchdogTick } from "../../../src/services/run-watchdog.ts";
import { trackRun, untrackRun } from "../../../src/services/run-tracker.ts";

getTestApp();

const PACKAGE_ID = "@test/gate-deadline-agent";
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const WATCHDOG = { intervalSeconds: 30, stallThresholdSeconds: 60, maxFinalizesPerTick: 100 };

async function seedQueuedRun(ctx: TestContext, bootDeadlineAt: Date): Promise<string> {
  const runId = `run_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  await db.insert(runs).values({
    id: runId,
    packageId: PACKAGE_ID,
    orgId: ctx.orgId,
    spaceId: ctx.defaultSpaceId,
    status: "pending",
    runOrigin: "platform",
    sinkSecretEncrypted: encrypt("a".repeat(43)),
    sinkExpiresAt: new Date(Date.now() + 3600_000),
    startedAt: new Date(),
    lastHeartbeatAt: new Date(),
    bootDeadlineAt,
    lastEventSequence: 0,
  });
  return runId;
}

async function readRun(runId: string) {
  const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
  return row!;
}

describe("run gate — boot deadline", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ email: "gate@test.dev", orgSlug: "gate-org" });
    await seedPackage({ orgId: ctx.orgId, id: PACKAGE_ID, type: "agent" });
  });

  it("keeps the watchdog off a queued run until the bound, and re-bases its deadline at the grant", async () => {
    const budgetMs = getEnv().RUN_BOOT_DEADLINE_SECONDS * 1000;
    const stallMs = getEnv().RUN_STALL_THRESHOLD_SECONDS * 1000;
    // Its creation-time deadline passes while it waits.
    const runId = await seedQueuedRun(ctx, new Date(Date.now() + 40));
    const gate = createRunGate({ max: () => 1, beatIntervalMs: 10 });
    const running = await gate.acquire("run_other", new AbortController().signal);

    const enteredAt = Date.now();
    const slot = gate.acquire(runId, new AbortController().signal);
    await wait(120);
    await runWatchdogTick(WATCHDOG);

    const queued = await readRun(runId);
    expect(queued.sinkClosedAt).toBeNull();
    expect(queued.status).toBe("pending");
    // Just past the gate's own bound, so a dead process still leaves it to the watchdog.
    const queuedDeadline = queued.bootDeadlineAt!.getTime();
    expect(queuedDeadline).toBeGreaterThanOrEqual(enteredAt + budgetMs + stallMs);
    expect(queuedDeadline).toBeLessThanOrEqual(Date.now() + budgetMs + stallMs);

    const grantedAt = Date.now();
    running.release();
    await slot;
    const granted = await readRun(runId);
    expect(granted.bootDeadlineAt!.getTime()).toBeGreaterThanOrEqual(grantedAt + budgetMs - 50);
    expect(granted.bootDeadlineAt!.getTime()).toBeLessThanOrEqual(Date.now() + budgetMs);

    // Nothing re-bases it after the grant.
    await wait(50);
    expect((await readRun(runId)).bootDeadlineAt!.getTime()).toBe(
      granted.bootDeadlineAt!.getTime(),
    );
  });

  it("fails a run still queued at the bound with the capacity error, the watchdog ticking meanwhile", async () => {
    const runId = await seedQueuedRun(ctx, new Date(Date.now() + 300_000));
    const controller = trackRun(runId);
    const gate = createRunGate({ max: () => 1, bootBudgetMs: () => 150, beatIntervalMs: 10 });
    const running = await gate.acquire("run_other", new AbortController().signal);
    let granted = false;
    const slot = gate.acquire(runId, controller.signal).then(() => (granted = true));

    await wait(100);
    await runWatchdogTick(WATCHDOG);
    expect((await readRun(runId)).status).toBe("pending");

    await expect(slot).rejects.toBeDefined();
    await runWatchdogTick(WATCHDOG);
    const failed = await readRun(runId);
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe(RUN_CAPACITY_TIMEOUT_ERROR);
    expect(failed.sinkClosedAt).not.toBeNull();
    expect(controller.signal.aborted).toBe(true);
    expect(gate.queuedRuns()).toEqual([]);

    running.release();
    await wait(10);
    expect(granted).toBe(false);
    expect(gate.stats().active).toBe(0);
    untrackRun(runId);
  });

  it("leaves a run granted just before the bound pending", async () => {
    const runId = await seedQueuedRun(ctx, new Date(Date.now() + 300_000));
    const gate = createRunGate({ max: () => 1, bootBudgetMs: () => 150, beatIntervalMs: 10 });
    const running = await gate.acquire("run_other", new AbortController().signal);
    const slot = gate.acquire(runId, new AbortController().signal);

    await wait(110);
    running.release();
    (await slot).release();
    await wait(100);

    const row = await readRun(runId);
    expect(row.status).toBe("pending");
    expect(row.sinkClosedAt).toBeNull();
  });

  it("a run that never reports after the grant is still failed at its deadline", async () => {
    const runId = await seedQueuedRun(ctx, new Date(Date.now() + 300_000));
    const gate = createRunGate({ max: () => 1, beatIntervalMs: 10 });
    await gate.acquire(runId, new AbortController().signal);

    // Time passes past the deadline the grant set, with no event from the run.
    await db
      .update(runs)
      .set({ bootDeadlineAt: new Date(Date.now() - 1000) })
      .where(eq(runs.id, runId));
    await runWatchdogTick(WATCHDOG);

    const failed = await readRun(runId);
    expect(failed.status).toBe("failed");
    expect(failed.error).toContain("never started executing");
  });

  it("aborts a queued run whose sink was closed while it waited", async () => {
    const runId = await seedQueuedRun(ctx, new Date(Date.now() + 300_000));
    const controller = trackRun(runId);
    const gate = createRunGate({ max: () => 1, beatIntervalMs: 10 });
    const running = await gate.acquire("run_other", new AbortController().signal);
    const slot = gate.acquire(runId, controller.signal);

    await db
      .update(runs)
      .set({ sinkClosedAt: new Date(), status: "cancelled" })
      .where(eq(runs.id, runId));

    await expect(slot).rejects.toBeDefined();
    expect(gate.queuedRuns()).toEqual([]);
    running.release();
    untrackRun(runId);
  });
});
