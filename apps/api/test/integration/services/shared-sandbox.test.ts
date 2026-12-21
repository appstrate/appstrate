// SPDX-License-Identifier: Apache-2.0

/** How the owner of a shared sandbox ends the runs sharing it: in what order, and for how long. */

import { beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { runs } from "@appstrate/db/schema";
import { encrypt } from "@appstrate/connect";
import { sharedSandbox } from "../../../src/services/run-loop/shared-sandbox.ts";
import type { SandboxSession } from "../../../src/services/run-loop/sandbox-session.ts";
import { registerHostedRun, trackRun, untrackRun } from "../../../src/services/run-tracker.ts";
import { synthesiseFinalize } from "../../../src/services/run-event-ingestion.ts";
import { getTestApp } from "../../helpers/app.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { defaultTestAgentResources } from "../../helpers/run-resources.ts";
import { seedAgent, seedRun } from "../../helpers/seed.ts";

getTestApp();

describe("the end of a shared sandbox", () => {
  let ctx: TestContext;
  let agentId: string;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "sharedend" });
    agentId = `@${ctx.org.slug}/agent`;
    await seedAgent({ id: agentId, orgId: ctx.orgId, createdBy: ctx.user.id });
  });

  const sandboxOf = (timeouts?: { endMs: number; failMs: number }) =>
    sharedSandbox(
      {
        runId: "run_owner",
        specs: [],
        integrationVersions: {},
        runSize: null,
        resources: defaultTestAgentResources(),
      },
      timeouts,
    );

  /** A running run this process hosts, whose loop is `loop`, given its signal. */
  async function hostedRun(loop: (signal: AbortSignal) => Promise<void>) {
    const run = await seedRun({
      packageId: agentId,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
      status: "running",
      sinkSecretEncrypted: encrypt("sink-secret"),
      sinkExpiresAt: new Date(Date.now() + 3_600_000),
    });
    const controller = trackRun(run.id);
    const release = registerHostedRun(run.id);
    const done = loop(controller.signal).finally(() => {
      untrackRun(run.id);
      release();
    });
    return { id: run.id, signal: controller.signal, done };
  }

  const aborted = (signal: AbortSignal) =>
    new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));

  async function rowOf(runId: string) {
    const [row] = await db.select().from(runs).where(eq(runs.id, runId));
    return row!;
  }

  it("cancels every sharer, says which run ended, and admits none after", async () => {
    const sandbox = sandboxOf();
    const child = await hostedRun(aborted);
    const deeper = await hostedRun(aborted);
    const leave = [await sandbox.join(child.id), await sandbox.join(deeper.id)];
    const ending = sandbox.end();
    // Aborted at once: neither reads what the sandbox answers from here on.
    expect([child.signal.aborted, deeper.signal.aborted]).toEqual([true, true]);
    await ending;
    expect(await rowOf(child.id)).toMatchObject({
      status: "cancelled",
      error: "Cancelled: the run run_owner, whose workspace it shares, ended",
    });
    expect(await rowOf(deeper.id)).toMatchObject({
      status: "cancelled",
      error: "Cancelled: the run run_owner, whose workspace it shares, ended",
    });
    for (const release of leave) release!();

    const late = await hostedRun(aborted);
    expect(sandbox.available()).toBe(false);
    expect(await sandbox.join(late.id)).toBeNull();
    expect((await rowOf(late.id)).status).toBe("cancelled");
  });

  it("ends at once when no run shares it any more", async () => {
    const sandbox = sandboxOf({ endMs: 60_000, failMs: 60_000 });
    const finished = Promise.withResolvers<void>();
    const child = await hostedRun(() => finished.promise);
    (await sandbox.join(child.id))!();
    await sandbox.end();
    expect(child.signal.aborted).toBe(false);
    finished.resolve();
    await child.done;
  });

  it("does not wait past its bound for a sharer that does not stop, which still ends `cancelled`", async () => {
    const sandbox = sandboxOf({ endMs: 100, failMs: 100 });
    const stopped = Promise.withResolvers<void>();
    const child = await hostedRun(() => stopped.promise);
    await sandbox.join(child.id);
    const started = Date.now();
    await sandbox.end();
    expect(Date.now() - started).toBeLessThan(5_000);
    expect((await rowOf(child.id)).status).toBe("running");
    stopped.resolve();
    await child.done;
    while ((await rowOf(child.id)).status === "running") await Bun.sleep(10);
    expect((await rowOf(child.id)).status).toBe("cancelled");
  });

  it("lets a sharer fail with the loss of the sandbox, as its owner does", async () => {
    const sandbox = sandboxOf();
    const lost = { lostError: () => new Error("gone") } as unknown as SandboxSession;
    sandbox.open(Promise.resolve(lost), new AbortController().signal);
    await Bun.sleep(0);
    const lossRead = Promise.withResolvers<void>();
    const child = await hostedRun(() => lossRead.promise);
    const leave = (await sandbox.join(child.id))!;
    const ending = sandbox.end();
    // Its loop reads the loss after its owner did, which has not cancelled it meanwhile.
    await Bun.sleep(200);
    expect(child.signal.aborted).toBe(false);
    await synthesiseFinalize(child.id, {
      status: "failed",
      error: { message: "The sandbox of run run_owner stopped answering" },
    });
    lossRead.resolve();
    await child.done;
    leave();
    await ending;
    expect(await rowOf(child.id)).toMatchObject({
      status: "failed",
      error: "The sandbox of run run_owner stopped answering",
    });
  });

  it("a sharer waits for a sandbox still starting, and stops waiting when it is stopped itself", async () => {
    const sandbox = sandboxOf();
    const opening = Promise.withResolvers<SandboxSession>();
    sandbox.open(opening.promise, new AbortController().signal);
    const run = (signal: AbortSignal) => ({ runToken: "t", callTimeoutMs: 1_000, signal });
    const stopped = new AbortController();
    const given = sandbox.attach(run(stopped.signal));
    const waiting = sandbox.attach(run(new AbortController().signal));
    stopped.abort(new Error("stopped"));
    await expect(given).rejects.toThrow("stopped");
    const attached = {} as SandboxSession;
    opening.resolve({ attach: () => attached, lostError: () => null } as unknown as SandboxSession);
    expect(await waiting).toBe(attached);
  });
});
