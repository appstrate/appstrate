// SPDX-License-Identifier: Apache-2.0

/**
 * A run tree whole (#2742): a parent and its child each run a real Pi loop in this process, from
 * the launch route to the finalize, against a scripted model that answers by who is asking.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { eq, isNotNull } from "drizzle-orm";
import { _resetCacheForTesting as resetEnvCache } from "@appstrate/env";
import { runs, spacePackages } from "@appstrate/db/schema";
import {
  inProcessRunTransport,
  setInProcessRunTransport,
} from "../../../src/services/run-launcher/run-transport.ts";
import { setDefaultModel } from "../../../src/services/org-models.ts";
import { runGateStats } from "../../../src/services/run-loop/run-gate.ts";
import { childRunResult } from "../../../src/services/run-tree-tools.ts";
import { activatePackage } from "../../../src/services/space-packages.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { waitForRunPipelineSettled, waitUntil } from "../../helpers/run-connection-fixtures.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import {
  hang,
  launchInlineRun,
  runEnded,
  scriptModel,
  seedScriptedModel,
} from "../../helpers/scripted-model.ts";
import { seedAgent, seedPublishedVersion } from "../../helpers/seed.ts";
import { runTranscript } from "../../helpers/transcript.ts";
import type { CompletionAnswer } from "../../../../../e2e/helpers/completion-stream.ts";
import { holdTimers } from "../../../../../packages/runner-pi/test/helpers.ts";

const PLATFORM = "@appstrate/platform";
const PARENT_PROMPT = "Coordinate the count.";
const CHILD_PROMPT = "Count the invoices.";
const CHILD_ANSWER = "There are 42 invoices.";
// A parent's budget no test lives through: its child's, a little less, is ended by hand.
const LONG_SECONDS = 800;

type Model = (request: {
  body: string;
  signal: AbortSignal;
  turn: number;
}) => Promise<CompletionAnswer>;

describe("a run tree, both loops in this process", () => {
  let ctx: TestContext;
  let restoreSystemPackages: () => void;
  let appTransport: ReturnType<typeof setInProcessRunTransport>;
  let timers: ReturnType<typeof holdTimers>;
  const maxConcurrency = process.env.RUN_LOOP_MAX_CONCURRENCY;

  beforeEach(async () => {
    await truncateAll();
    restoreSystemPackages = await installRuntimeBoundSystemPackages();
    ctx = await createTestContext({ orgSlug: "treeprocess" });
    await setDefaultModel(ctx.orgId, await seedScriptedModel(ctx.orgId));
    appTransport = inProcessRunTransport();
    timers = holdTimers();
  });

  afterEach(async () => {
    timers.restore();
    await waitForRunPipelineSettled();
    setInProcessRunTransport(appTransport);
    restoreSystemPackages();
    if (maxConcurrency === undefined) delete process.env.RUN_LOOP_MAX_CONCURRENCY;
    else process.env.RUN_LOOP_MAX_CONCURRENCY = maxConcurrency;
    resetEnvCache();
    expect(runGateStats().active).toBe(0);
  });

  /** Answers the runs' model requests: the child is the run whose task is {@link CHILD_PROMPT}. */
  function serve(models: { parent: Model; child: Model }) {
    const turns = { parent: 0, child: 0 };
    scriptModel((body, signal) => {
      // A child's prompt is in its parent's transcript too, the parent's in no child's.
      const who = body.includes(PARENT_PROMPT) ? "parent" : "child";
      return models[who]({ body, signal, turn: ++turns[who] });
    });
  }

  const launchParent = (timeout: number) =>
    launchInlineRun(ctx, PARENT_PROMPT, {
      display_name: "Coordinator",
      timeout,
      dependencies: { integrations: { [PLATFORM]: "^1.0.0" } },
      integrations_configuration: { [PLATFORM]: { tools: ["start_run", "cancel_run", "log"] } },
    });

  const gateReaches = (key: keyof ReturnType<typeof runGateStats>, count: number) =>
    waitUntil(`${count} ${key} in the run gate`, () => runGateStats()[key] === count);

  /** The child's deadline, the one timer between its parent's last nudge and its parent's own. */
  const passChildDeadline = () =>
    timers.fire((LONG_SECONDS - 50) * 1_000, (LONG_SECONDS - 5) * 1_000);

  const childOf = async (parentId: string) =>
    (await db.select().from(runs).where(eq(runs.originRunId, parentId)))[0]!;

  const START_CHILD: CompletionAnswer = {
    name: "start_run",
    arguments: {
      kind: "inline",
      manifest: {
        display_name: "Counter",
        // More than its parent has left, which is then its budget.
        timeout: 2 * LONG_SECONDS,
      },
      prompt: CHILD_PROMPT,
      wait: false,
    },
  };

  it("the parent waits for its child, is woken by its end, and ends with its last turn's answer", async () => {
    let woken = "";
    serve({
      parent: async ({ body, turn }) => {
        if (turn === 1) return START_CHILD;
        if (turn === 2) return "I wait for the count.";
        woken = body;
        return "The count is in: 42.";
      },
      child: async () => {
        // Its parent waits: the only slot held is the child's.
        await gateReaches("active", 1);
        return CHILD_ANSWER;
      },
    });

    const parentId = await launchParent(30);
    const parent = await runEnded(parentId);
    const child = await childOf(parentId);
    expect(parent).toMatchObject({ status: "success", error: null });
    expect(child).toMatchObject({ status: "success", rootRunId: parentId });
    expect(child.completedAt!.getTime()).toBeLessThanOrEqual(parent.completedAt!.getTime());
    expect(woken).toContain(CHILD_ANSWER);
    expect(woken).toContain("No run you launched is still running.");
    expect(await childRunResult(ctx.orgId, parent)).toEqual({ message: "The count is in: 42." });
    const steps = (await runTranscript(parentId)).filter(
      (entry) => entry.kind === "step" && entry.type === "child_run_ended",
    );
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({
      data: { living: 0, runs: [{ id: child.id, name: "Counter", status: "success" }] },
    });
  });

  it("a parent that cancels its child ends with the answer it gives next, woken by nothing", async () => {
    let parentTurns = 0;
    const calling = Promise.withResolvers<void>();
    serve({
      parent: async ({ turn }) => {
        parentTurns = turn;
        if (turn === 1) return START_CHILD;
        if (turn === 2) {
          await calling.promise;
          const [child] = await db
            .select({ id: runs.id })
            .from(runs)
            .where(isNotNull(runs.rootRunId));
          return { name: "cancel_run", arguments: { run_id: child!.id } };
        }
        return turn === 3 ? "I did without the count." : "Nothing to add.";
      },
      child: ({ signal }) => {
        calling.resolve();
        return hang(signal);
      },
    });

    const parentId = await launchParent(30);
    const parent = await runEnded(parentId);
    expect(await childOf(parentId)).toMatchObject({ status: "cancelled" });
    expect(parent).toMatchObject({ status: "success", error: null });
    expect(parentTurns).toBe(3);
    expect(await childRunResult(ctx.orgId, parent)).toEqual({
      message: "I did without the count.",
    });
    const types = (await runTranscript(parentId)).map(
      (entry) => entry.kind === "step" && entry.type,
    );
    expect(types).not.toContain("child_run_ended");
  });

  it("a waiting parent is alerted that its child went silent, and cancels it", async () => {
    let woken = "";
    let clock: { mockRestore(): void } | undefined;
    serve({
      parent: async ({ body, turn }) => {
        if (turn === 1) return START_CHILD;
        if (turn === 2) return "I wait for the count.";
        if (turn > 3) return "I did without the count.";
        woken = body;
        const [child] = await db
          .select({ id: runs.id })
          .from(runs)
          .where(isNotNull(runs.rootRunId));
        return { name: "cancel_run", arguments: { run_id: child!.id } };
      },
      child: async ({ signal }) => {
        // The watch's timer: five minutes, less what the child took to call its model. The parent
        // arms it once it waits, after giving its slot back.
        const silence = [290_000, 299_999] as const;
        await waitUntil("the watch's timer", () => timers.armed(...silence));
        // Its model is asked while what precedes the answer is recorded: later, it would be activity.
        const [child] = await db
          .select({ id: runs.id })
          .from(runs)
          .where(isNotNull(runs.rootRunId));
        await waitUntil("the child's start on record", async () =>
          (await runTranscript(child!.id)).some(
            (entry) => entry.kind === "step" && entry.type === "runtime_ready",
          ),
        );
        const { now } = Date;
        clock = spyOn(Date, "now").mockImplementation(() => now.call(Date) + 302_000);
        timers.fire(...silence);
        return hang(signal);
      },
    });

    const parentId = await launchParent(LONG_SECONDS);
    const parent = await runEnded(parentId).finally(() => clock?.mockRestore());
    expect(woken).toContain("has recorded nothing for 5 minutes and is still running");
    expect(await childOf(parentId)).toMatchObject({ status: "cancelled" });
    expect(parent).toMatchObject({ status: "success", error: null });
    const steps = (await runTranscript(parentId)).filter((entry) => entry.kind === "step");
    expect(steps.map(({ type }) => type)).not.toContain("child_run_ended");
    expect(steps.filter(({ type }) => type === "child_run_alert")).toMatchObject([
      { level: "warn", data: { reason: "silent", run: { name: "Counter", status: "running" } } },
    ]);
  });

  it("a child out of time ends `timeout` before its parent, which is told and concludes", async () => {
    let woken = "";
    serve({
      parent: async ({ body, turn }) => {
        if (turn === 1) return START_CHILD;
        if (turn === 2) return "I wait for the count.";
        woken = body;
        return "The count did not come in time.";
      },
      child: async ({ signal }) => {
        await gateReaches("active", 1);
        const cut = hang(signal);
        passChildDeadline();
        return cut;
      },
    });

    const parentId = await launchParent(LONG_SECONDS);
    const parent = await runEnded(parentId);
    const child = await childOf(parentId);
    expect(child.status).toBe("timeout");
    expect(child.error).toMatch(/Run timed out after 7\d\ds/);
    expect(parent).toMatchObject({ status: "success", error: null });
    expect(woken).toContain("Run timed out after");
  });

  it("a child whose time passes in the run queue ends `timeout` without calling its model", async () => {
    // One slot, which the parent holds past its child's deadline.
    process.env.RUN_LOOP_MAX_CONCURRENCY = "1";
    resetEnvCache();
    let childCalls = 0;
    let childAtTurnEnd: string | undefined;
    serve({
      parent: async ({ turn }) => {
        if (turn === 1) return START_CHILD;
        if (turn === 2) {
          const [child] = await db
            .select({ id: runs.id })
            .from(runs)
            .where(isNotNull(runs.rootRunId));
          await gateReaches("waiting", 1);
          passChildDeadline();
          childAtTurnEnd = (await runEnded(child!.id)).status;
        }
        return "Done without the count.";
      },
      child: async () => {
        childCalls += 1;
        return CHILD_ANSWER;
      },
    });

    const parentId = await launchParent(LONG_SECONDS);
    const parent = await runEnded(parentId);
    const child = await childOf(parentId);
    expect(childAtTurnEnd).toBe("timeout");
    expect(child.error).toContain("timed out before it started");
    expect(childCalls).toBe(0);
    expect(parent).toMatchObject({ status: "success", error: null });
  });

  it("a named child runs on its member's own model, its parent on the organization's", async () => {
    const modelId = await seedScriptedModel(ctx.orgId, "own", ctx.user.id);
    const child = `@${ctx.org.slug}/counter`;
    await seedAgent({
      id: child,
      orgId: ctx.orgId,
      homeSpaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      draftContent: CHILD_PROMPT,
    });
    await seedPublishedVersion(child, "1.0.0", { content: CHILD_PROMPT });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, child);
    await db.update(spacePackages).set({ modelId }).where(eq(spacePackages.packageId, child));
    serve({
      parent: async ({ turn }) =>
        turn === 1
          ? {
              name: "start_run",
              arguments: { kind: "agent", scope: `@${ctx.org.slug}`, name: "counter" },
            }
          : "Done.",
      child: async () => CHILD_ANSWER,
    });
    const parentId = await launchParent(LONG_SECONDS);
    expect(await runEnded(parentId)).toMatchObject({ status: "success", payerUserId: null });
    expect(await childOf(parentId)).toMatchObject({
      status: "success",
      modelId,
      payerUserId: ctx.user.id,
    });
  });
});
