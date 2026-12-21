// SPDX-License-Identifier: Apache-2.0

/**
 * A run tree whole (#2742): a parent and its child each run a real Pi loop in this process, from
 * the launch route to the finalize, against a scripted model that answers by who is asking.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { _resetCacheForTesting as resetEnvCache } from "@appstrate/env";
import { runs } from "@appstrate/db/schema";
import { TERMINAL_RUN_STATUSES } from "@appstrate/db/run-status";
import {
  inProcessRunTransport,
  setInProcessRunTransport,
} from "../../../src/services/run-launcher/run-transport.ts";
import { setDefaultModel } from "../../../src/services/org-models.ts";
import { runGateStats } from "../../../src/services/run-loop/run-gate.ts";
import { childRunResult } from "../../../src/services/run-tree-tools.ts";
import { getTestApp } from "../../helpers/app.ts";
import { authHeaders, createTestContext, type TestContext } from "../../helpers/auth.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { waitForRunPipelineSettled } from "../../helpers/run-connection-fixtures.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import { seedOrgModel, seedOrgModelProviderKey } from "../../helpers/seed.ts";
import { runTranscript } from "../../helpers/transcript.ts";

const app = getTestApp();

const PLATFORM = "@appstrate/platform";
const PARENT_PROMPT = "Coordinate the count.";
const CHILD_PROMPT = "Count the invoices.";
const CHILD_ANSWER = "There are 42 invoices.";

type Reply = { text: string } | { startRun: Record<string, unknown> };
type Model = (request: { body: string; signal: AbortSignal; turn: number }) => Promise<Reply>;

/** One streamed chat completion. */
function completion(reply: Reply, declared: string[]): Response {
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
                id: "call_start",
                type: "function",
                function: {
                  name: declared.find((name) => name.endsWith("start_run")),
                  arguments: JSON.stringify(reply.startRun),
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
  });

  afterEach(async () => {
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
          integrations_configuration: { [PLATFORM]: { tools: ["start_run", "log"] } },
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

  const childOf = async (parentId: string) =>
    (await db.select().from(runs).where(eq(runs.originRunId, parentId)))[0]!;

  const START_CHILD: Reply = {
    startRun: {
      kind: "inline",
      manifest: { display_name: "Counter" },
      prompt: CHILD_PROMPT,
      wait: false,
    },
  };

  it("the parent waits for its child, is woken by its end, and ends with its last turn's answer", async () => {
    const parentSettled = Promise.withResolvers<void>();
    let woken = "";
    serve({
      parent: async ({ body, turn }) => {
        if (turn === 1) return START_CHILD;
        if (turn === 2) {
          // The child answers once this turn, which launches nothing more, is over.
          setTimeout(parentSettled.resolve, 100);
          return { text: "I wait for the count." };
        }
        woken = body;
        return { text: "The count is in: 42." };
      },
      child: async () => {
        await parentSettled.promise;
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
      data: { living: 0, runs: [{ id: child.id, status: "success" }] },
    });
  });

  it("the parent times out while its child runs: the parent is `timeout`, the child `cancelled`", async () => {
    // One slot for both: the child, whose own budget is what its parent had left, starts once the
    // parent waits, so the parent runs out first, with its slot taken.
    process.env.RUN_LOOP_MAX_CONCURRENCY = "1";
    resetEnvCache();
    serve({
      parent: async ({ turn }) => {
        if (turn === 1) return START_CHILD;
        await Bun.sleep(1_500);
        return { text: "I wait for the count." };
      },
      child: ({ signal }) =>
        new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
        ),
    });

    const parentId = await launchParent(3);
    const parent = await ended(parentId);
    expect(parent.status).toBe("timeout");
    expect(parent.error).toContain("Run timed out after 3s");
    const child = await ended((await childOf(parentId)).id);
    expect(child.status).toBe("cancelled");
    expect(child.error).toContain(parentId);
  });
});
