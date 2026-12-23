// SPDX-License-Identifier: Apache-2.0

/**
 * The tool budget through a real Pi session, its compaction included, against a stub provider
 * that reports as usage what the request it received weighs: what a tool may answer inline follows
 * the context, turn after turn.
 */

import { describe, expect, it } from "bun:test";
import { CHARS_PER_TOKEN } from "@appstrate/core/token-budget";
import { createLargeResultStore } from "../src/large-result/store.ts";
import { unsafeSchema, type ExtensionFactory } from "../src/pi-sdk.ts";
import { INLINE_CAP_TOKENS } from "../src/large-result/token-budget.ts";
import { largeResultFinisher } from "../src/read-resource-tool.ts";
import { runAgainstStub, stepsOf, stubGatewayModel, type StubRequest } from "./helpers.ts";

/** Under the inline cap. */
const PART_TOKENS = 5_000;
const KEPT = "Result too large to show inline";

function answer(delta: unknown, finish: string, usage: unknown): Response {
  const base = { id: "c1", object: "chat.completion.chunk", created: 0, model: "gateway-model" };
  const frames = [
    { ...base, choices: [{ index: 0, delta, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: finish }], usage },
  ];
  return new Response(
    frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  );
}

/**
 * Runs an agent that makes `calls` calls of `read` in each of `turns` messages, each answered
 * `partTokens` of text, and answers for each turn how many of its results were kept aside.
 */
async function readingRun(options: {
  contextWindow?: number;
  maxTokens?: number;
  turns: number;
  calls?: number;
  partTokens?: number;
  usage?: "absent";
}) {
  const store = createLargeResultStore({ maxBytesPerOwner: 1 << 26, maxTotalBytes: 1 << 26 });
  const budget = store.open({ kind: "run", orgId: "org_1", spaceId: "spc_1", id: "run_1" });
  const finish = largeResultFinisher(budget);
  const text = "x".repeat((options.partTokens ?? PART_TOKENS) * CHARS_PER_TOKEN);
  const kept: number[] = [];
  const read: ExtensionFactory = (pi) => {
    pi.registerTool({
      name: "read",
      label: "read",
      description: "Reads a part.",
      parameters: unsafeSchema<Record<string, never>>({ type: "object", properties: {} }),
      execute: async (toolCallId) => {
        const result = await finish(
          { content: [{ type: "text", text }] },
          { toolCallId, integrationId: "files" },
        );
        if (JSON.stringify(result.content).includes(KEPT)) kept[kept.length - 1]!++;
        return { ...result, details: undefined };
      },
    });
  };
  const usageOf = (request: StubRequest) => {
    if (options.usage === "absent") return undefined;
    const prompt = Math.ceil(request.body.length / 3.5);
    return { prompt_tokens: prompt, completion_tokens: 50, total_tokens: prompt + 50 };
  };
  const { sink } = await runAgainstStub({
    model: (origin) => ({
      ...stubGatewayModel("openai-completions")(origin),
      ...(options.contextWindow ? { contextWindow: options.contextWindow } : {}),
      ...(options.maxTokens ? { maxTokens: options.maxTokens } : {}),
    }),
    respond: (request) => {
      const usage = usageOf(request);
      if (request.body.includes("context summarization assistant")) {
        return answer({ role: "assistant", content: "Goal: read on." }, "stop", usage);
      }
      if (kept.length === options.turns) {
        return answer({ role: "assistant", content: "done" }, "stop", usage);
      }
      kept.push(0);
      const calls = Array.from({ length: options.calls ?? 1 }, (_, index) => ({
        index,
        id: `call_${kept.length}_${index}`,
        type: "function",
        function: { name: "read", arguments: "{}" },
      }));
      return answer({ role: "assistant", tool_calls: calls }, "tool_calls", usage);
    },
    runner: { noWorkspace: true, extensionFactories: [read], toolBudget: budget.tokenBudget },
  });
  expect(sink.finalized?.status).toBe("success");
  return { kept, compactions: stepsOf(sink.events, "compaction").length };
}

const total = (counts: number[]) => counts.reduce((sum, count) => sum + count, 0);

describe("the tool budget of a Pi session", () => {
  it("keeps nothing aside in a long loop whose window has room", async () => {
    // 60 × 5 000 tokens: three times what one turn may take.
    const { kept, compactions } = await readingRun({ contextWindow: 1_000_000, turns: 60 });
    expect(kept).toHaveLength(60);
    expect(total(kept)).toBe(0);
    expect(compactions).toBe(0);
  }, 30_000);

  it("stops the parallel calls of one turn at the turn's budget, and the next turn starts anew", async () => {
    const { kept } = await readingRun({ contextWindow: 1_000_000, turns: 2, calls: 25 });
    expect(kept).toEqual([25 - 100_000 / PART_TOKENS, 25 - 100_000 / PART_TOKENS]);
  }, 30_000);

  it("does not take a context for empty when the provider reports no usage", async () => {
    // The first turn leaves some 24 000 tokens of the assumed 128 000 before the reserve.
    const { kept, compactions } = await readingRun({ usage: "absent", turns: 2, calls: 25 });
    expect(compactions).toBeLessThanOrEqual(1);
    expect(kept).toEqual([5, 20]);
  }, 30_000);

  it.each([
    ["the assumed window", {}],
    [
      "a reserve smaller than one result",
      { contextWindow: 128_000, maxTokens: 4_096, partTokens: INLINE_CAP_TOKENS },
    ],
    [
      "a reserve far smaller than one result",
      { contextWindow: 200_000, maxTokens: 2_048, partTokens: INLINE_CAP_TOKENS },
    ],
    ["a provider that reports no usage", { usage: "absent" as const }],
  ])(
    "is given its room back by each compaction: %s",
    async (_, options) => {
      const { kept, compactions } = await readingRun({ ...options, turns: 80 });
      expect(compactions).toBeGreaterThanOrEqual(3);
      // At most the turn a compaction follows.
      expect(total(kept)).toBeLessThanOrEqual(compactions);
      // Never two turns in a row: the read made again after the compaction is shown.
      expect(kept.join("")).not.toContain("11");
    },
    30_000,
  );
});
