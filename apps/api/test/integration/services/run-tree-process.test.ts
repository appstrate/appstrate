// SPDX-License-Identifier: Apache-2.0

/**
 * A run tree whole (#2742): a parent and its child each run a real Pi loop in this process, from
 * the launch route to the finalize, against a scripted model that answers by who is asking.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { eq, isNotNull } from "drizzle-orm";
import { _resetCacheForTesting as resetEnvCache } from "@appstrate/env";
import { runs, spacePackages } from "@appstrate/db/schema";
import { TERMINAL_RUN_STATUSES } from "@appstrate/db/run-status";
import {
  inProcessRunTransport,
  setInProcessRunTransport,
} from "../../../src/services/run-launcher/run-transport.ts";
import { setDefaultModel } from "../../../src/services/org-models.ts";
import { runGateStats } from "../../../src/services/run-loop/run-gate.ts";
import { childRunResult } from "../../../src/services/run-tree-tools.ts";
import { activatePackage } from "../../../src/services/space-packages.ts";
import { getTestApp } from "../../helpers/app.ts";
import { authHeaders, createTestContext, type TestContext } from "../../helpers/auth.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { waitForRunPipelineSettled } from "../../helpers/run-connection-fixtures.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import {
  seedAgent,
  seedOrgModel,
  seedOrgModelProviderKey,
  seedPublishedVersion,
} from "../../helpers/seed.ts";
import { runTranscript } from "../../helpers/transcript.ts";
import { holdTimers } from "../../../../../packages/runner-pi/test/helpers.ts";

const app = getTestApp();

const PLATFORM = "@appstrate/platform";
const PARENT_PROMPT = "Coordinate the count.";
const CHILD_PROMPT = "Count the invoices.";
const CHILD_ANSWER = "There are 42 invoices.";
// A parent's budget no test lives through: its child's, a little less, is ended by hand.
const LONG_SECONDS = 800;

type Reply =
  { text: string } | { startRun: Record<string, unknown> } | { cancelRun: Record<string, unknown> };
type Model = (request: { body: string; signal: AbortSignal; turn: number }) => Promise<Reply>;

/** One streamed chat completion. */
function completion(reply: Reply, declared: string[]): Response {
  const [tool, args] =
    "startRun" in reply
      ? ["start_run", reply.startRun]
      : ["cancel_run", "cancelRun" in reply ? reply.cancelRun : {}];
  const chunk = (delta: unknown, finish: string | null) =>
    `data: ${JSON.stringify({
      id: "chatcmpl-1",
      object: "chat.completion.chunk",
      created: 0,
      model: "m",
      choices: [{ index: 0, delta, finish_reason: finish }],
      ...(finish ? { usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } } : {}),
    })}\n\n`;
  const body =
    "text" in reply
      ? chunk({ role: "assistant", content: reply.text }, null) + chunk({}, "stop")
      : chunk(
          {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: `call_${tool}`,
                type: "function",
                function: {
                  name: declared.find((name) => name.endsWith(tool)),
                  arguments: JSON.stringify(args),
                },
              },
            ],
          },
          null,
        ) + chunk({}, "tool_calls");
  return new Response(`${body}data: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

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
    // A chat-completions model, the wire format scripted below; its host is allowlisted in tests.
    const key = await seedOrgModelProviderKey({
      orgId: ctx.orgId,
      apiShape: "openai-completions",
      baseUrl: "https://api.anthropic.test",
      providerId: "openai-compatible",
    });
    const model = await seedOrgModel({
      orgId: ctx.orgId,
      configId: key.configId!,
      label: "Scripted",
      modelId: "m",
      enabled: true,
    });
    await setDefaultModel(ctx.orgId, model.id);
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
    const { provider } = inProcessRunTransport();
    appTransport = setInProcessRunTransport({
      provider,
      platform: async (request) => {
        const body = await request.text();
        const { tools = [] } = JSON.parse(body) as {
          tools?: Array<{ function: { name: string } }>;
        };
        // A child's prompt is in its parent's transcript too, the parent's in no child's.
        const who = body.includes(PARENT_PROMPT) ? "parent" : "child";
        const reply = await models[who]({ body, signal: request.signal, turn: ++turns[who] });
        return completion(
          reply,
          tools.map((tool) => tool.function.name),
        );
      },
    });
  }

  async function launchParent(timeout: number): Promise<string> {
    const response = await app.request("/api/runs/inline", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({
        manifest: {
          name: "@inline/ignored",
          display_name: "Coordinator",
          version: "0.0.0",
          type: "agent",
          schema_version: "0.2",
          timeout,
          dependencies: { integrations: { [PLATFORM]: "^1.0.0" } },
          integrations_configuration: { [PLATFORM]: { tools: ["start_run", "cancel_run", "log"] } },
        },
        prompt: PARENT_PROMPT,
      }),
    });
    const launched = (await response.json()) as { id: string };
    expect({ status: response.status, launched }).toMatchObject({ status: 201 });
    return launched.id;
  }

  async function ended(runId: string) {
    const deadline = Date.now() + 15_000;
    for (;;) {
      const [row] = await db.select().from(runs).where(eq(runs.id, runId));
      if (row && TERMINAL_RUN_STATUSES.has(row.status)) return row;
      if (Date.now() > deadline) throw new Error(`run ${runId} is still ${row?.status}`);
      await Bun.sleep(25);
    }
  }

  async function gateReaches(expected: Partial<ReturnType<typeof runGateStats>>) {
    const reached = () => {
      const stats: Record<string, unknown> = { ...runGateStats() };
      return Object.entries(expected).every(([key, value]) => stats[key] === value);
    };
    while (!reached()) await Bun.sleep(5);
  }

  /** The child's deadline, the one timer between its parent's last nudge and its parent's own. */
  const passChildDeadline = () =>
    timers.fire((LONG_SECONDS - 50) * 1_000, (LONG_SECONDS - 5) * 1_000);

  const childOf = async (parentId: string) =>
    (await db.select().from(runs).where(eq(runs.originRunId, parentId)))[0]!;

  const START_CHILD: Reply = {
    startRun: {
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
        if (turn === 2) return { text: "I wait for the count." };
        woken = body;
        return { text: "The count is in: 42." };
      },
      child: async () => {
        // Its parent waits: the only slot held is the child's.
        await gateReaches({ active: 1 });
        return { text: CHILD_ANSWER };
      },
    });

    const parentId = await launchParent(30);
    const parent = await ended(parentId);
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
          return { cancelRun: { run_id: child!.id } };
        }
        return { text: turn === 3 ? "I did without the count." : "Nothing to add." };
      },
      child: ({ signal }) =>
        new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          calling.resolve();
        }),
    });

    const parentId = await launchParent(30);
    const parent = await ended(parentId);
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

  it("a child out of time ends `timeout` before its parent, which is told and concludes", async () => {
    let woken = "";
    serve({
      parent: async ({ body, turn }) => {
        if (turn === 1) return START_CHILD;
        if (turn === 2) return { text: "I wait for the count." };
        woken = body;
        return { text: "The count did not come in time." };
      },
      child: async ({ signal }) => {
        await gateReaches({ active: 1 });
        return new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          passChildDeadline();
        });
      },
    });

    const parentId = await launchParent(LONG_SECONDS);
    const parent = await ended(parentId);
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
          await gateReaches({ waiting: 1 });
          passChildDeadline();
          childAtTurnEnd = (await ended(child!.id)).status;
        }
        return { text: "Done without the count." };
      },
      child: async () => {
        childCalls += 1;
        return { text: CHILD_ANSWER };
      },
    });

    const parentId = await launchParent(LONG_SECONDS);
    const parent = await ended(parentId);
    const child = await childOf(parentId);
    expect(childAtTurnEnd).toBe("timeout");
    expect(child.error).toContain("timed out before it started");
    expect(childCalls).toBe(0);
    expect(parent).toMatchObject({ status: "success", error: null });
  });

  it("a named child runs on its member's own model, its parent on the organization's", async () => {
    const key = await seedOrgModelProviderKey({
      orgId: ctx.orgId,
      apiShape: "openai-completions",
      baseUrl: "https://api.anthropic.test/member",
      providerId: "openai-compatible",
      ownerUserId: ctx.user.id,
    });
    const model = await seedOrgModel({
      orgId: ctx.orgId,
      configId: key.configId!,
      label: "Member's own",
      modelId: "own",
      enabled: true,
    });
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
    await db
      .update(spacePackages)
      .set({ modelId: model.id })
      .where(eq(spacePackages.packageId, child));
    serve({
      parent: async ({ turn }) =>
        turn === 1
          ? { startRun: { kind: "agent", scope: `@${ctx.org.slug}`, name: "counter" } }
          : { text: "Done." },
      child: async () => ({ text: CHILD_ANSWER }),
    });
    const parentId = await launchParent(LONG_SECONDS);
    expect(await ended(parentId)).toMatchObject({ status: "success", payerUserId: null });
    expect(await childOf(parentId)).toMatchObject({
      status: "success",
      modelId: model.id,
      payerUserId: ctx.user.id,
    });
  });
});
