// SPDX-License-Identifier: Apache-2.0

/**
 * The heartbeat write shared by the signed route and the pump of a hosted loop: it bumps an
 * open run only, and the pump writes nothing once the sink is closed or it is stopped. A sink
 * closed under a live loop aborts that loop.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { runs } from "@appstrate/db/schema";
import { encrypt } from "@appstrate/connect";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedPackage } from "../../helpers/seed.ts";
import { recordRunHeartbeat, startRunHeartbeat } from "../../../src/services/run-heartbeat.ts";
import { trackRun, untrackRun } from "../../../src/services/run-tracker.ts";

getTestApp();

const PACKAGE_ID = "@test/heartbeat-agent";
const OLD_HEARTBEAT = new Date(Date.now() - 5 * 60_000);
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function seedRun(ctx: TestContext, closed: boolean): Promise<string> {
  const runId = `run_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  await db.insert(runs).values({
    id: runId,
    packageId: PACKAGE_ID,
    orgId: ctx.orgId,
    spaceId: ctx.defaultSpaceId,
    status: closed ? "success" : "running",
    runOrigin: "platform",
    sinkSecretEncrypted: encrypt("a".repeat(43)),
    sinkExpiresAt: new Date(Date.now() + 3600_000),
    sinkClosedAt: closed ? new Date() : null,
    startedAt: new Date(),
    lastHeartbeatAt: OLD_HEARTBEAT,
  });
  return runId;
}

async function heartbeatOf(runId: string): Promise<number> {
  const [row] = await db
    .select({ lastHeartbeatAt: runs.lastHeartbeatAt })
    .from(runs)
    .where(eq(runs.id, runId));
  return row!.lastHeartbeatAt.getTime();
}

describe("run heartbeat", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ email: "beat@test.dev", orgSlug: "beat-org" });
    await seedPackage({ orgId: ctx.orgId, id: PACKAGE_ID, type: "agent" });
  });

  it("bumps a run whose sink is open", async () => {
    const runId = await seedRun(ctx, false);
    expect(await recordRunHeartbeat(runId)).toBe(true);
    expect(await heartbeatOf(runId)).toBeGreaterThan(OLD_HEARTBEAT.getTime());
  });

  it("writes nothing on a run whose sink is closed", async () => {
    const runId = await seedRun(ctx, true);
    expect(await recordRunHeartbeat(runId)).toBe(false);
    expect(await heartbeatOf(runId)).toBe(OLD_HEARTBEAT.getTime());
  });

  it("the pump beats while the sink is open", async () => {
    const runId = await seedRun(ctx, false);
    const pump = startRunHeartbeat(runId, { intervalMs: 5 });
    await wait(40);
    pump.stop();
    expect(await heartbeatOf(runId)).toBeGreaterThan(OLD_HEARTBEAT.getTime());
  });

  it("the pump writes nothing after the sink closed, aborts the loop once, and stops", async () => {
    const runId = await seedRun(ctx, true);
    const loop = trackRun(runId);
    let aborts = 0;
    loop.signal.addEventListener("abort", () => aborts++);
    let calls = 0;
    const pump = startRunHeartbeat(runId, {
      intervalMs: 5,
      record: async (id) => {
        calls++;
        return recordRunHeartbeat(id);
      },
    });
    await wait(60);

    expect(calls).toBe(1);
    expect(await heartbeatOf(runId)).toBe(OLD_HEARTBEAT.getTime());
    expect(loop.signal.aborted).toBe(true);
    expect(aborts).toBe(1);
    pump.stop();
    untrackRun(runId);
  });

  it("a run finalised elsewhere mid-life aborts its loop", async () => {
    const runId = await seedRun(ctx, false);
    const loop = trackRun(runId);
    const pump = startRunHeartbeat(runId, { intervalMs: 5 });
    await wait(20);
    expect(loop.signal.aborted).toBe(false);

    await db
      .update(runs)
      .set({ sinkClosedAt: new Date(), status: "failed" })
      .where(eq(runs.id, runId));
    await wait(30);

    expect(loop.signal.aborted).toBe(true);
    pump.stop();
    untrackRun(runId);
  });

  it("a stopped pump aborts nothing, and a failed write aborts nothing", async () => {
    const runId = "run_not_aborted";
    const loop = trackRun(runId);
    let calls = 0;
    const failing = startRunHeartbeat(runId, {
      intervalMs: 5,
      record: async () => {
        calls++;
        throw new Error("database unreachable");
      },
    });
    await wait(30);
    failing.stop();
    expect(calls).toBeGreaterThan(1);

    let release: (open: boolean) => void = () => {};
    const stopped = startRunHeartbeat(runId, {
      intervalMs: 5,
      record: () => new Promise<boolean>((resolve) => (release = resolve)),
    });
    await wait(15);
    stopped.stop();
    release(false);
    await wait(10);

    expect(loop.signal.aborted).toBe(false);
    untrackRun(runId);
  });

  it("the pump writes nothing after stop()", async () => {
    let calls = 0;
    const pump = startRunHeartbeat("run_any", {
      intervalMs: 5,
      record: async () => {
        calls++;
        return true;
      },
    });
    await wait(30);
    pump.stop();
    const atStop = calls;
    await wait(30);

    expect(atStop).toBeGreaterThan(0);
    expect(calls).toBe(atStop);
  });

  it("the pump survives a failed write", async () => {
    let calls = 0;
    const pump = startRunHeartbeat("run_any", {
      intervalMs: 5,
      record: async () => {
        calls++;
        if (calls === 1) throw new Error("database unreachable");
        return true;
      },
    });
    await wait(40);
    pump.stop();
    expect(calls).toBeGreaterThan(1);
  });
});
