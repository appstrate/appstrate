// SPDX-License-Identifier: Apache-2.0

/**
 * `runPiChat` on the shared transcript driver, against a stub provider: what one turn records in
 * the conversation's transcript (its answer, its tool exchanges, its closing step), for a turn
 * that completes, one the person stops, and one that reaches the tool step budget.
 */

import { describe, it, expect, afterAll, afterEach } from "bun:test";
import type { TranscriptEntry, TranscriptEntryBody } from "@appstrate/core/transcript";
import type { ChatUsageRecord } from "@appstrate/core/chat-contract";
import {
  CHAT_FINAL_STEP_SYSTEM_PROMPT,
  CHAT_TOOL_STEP_BUDGET,
} from "@appstrate/core/chat-turn-metadata";
import { createPiProxyModelBinding } from "@appstrate/runner-pi/model-binding";
import type { ExtensionAPI } from "@appstrate/runner-pi";
import { acquirePiChatSlot } from "../src/pi-chat/concurrency.ts";
import { runPiChat, type PiChatInput } from "../src/pi-chat/engine.ts";
import type { OrgModel } from "../src/llm.ts";
import { inertTurnSpaces } from "./turn-spaces.ts";

const ANSWER = "Bonjour le monde";

/** What the provider answers on request `n` (1-based): text, a tool call, or a parked stream. */
let script: (n: number) => "text" | "tool" | "park" = () => "text";
let requests = 0;
let parked: (() => void) | null = null;

function sse(body: unknown, finish: string): Response {
  const chunk = (delta: unknown) =>
    `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`;
  const frames =
    chunk({ role: "assistant" }) +
    chunk(body) +
    `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta: {}, finish_reason: finish }], usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 } })}\n\n` +
    "data: [DONE]\n\n";
  return new Response(frames, { headers: { "content-type": "text/event-stream" } });
}

const server = Bun.serve({
  port: 0,
  async fetch(req) {
    if (!new URL(req.url).pathname.endsWith("/chat/completions")) {
      return new Response("unexpected", { status: 404 });
    }
    await req.text();
    requests += 1;
    const move = script(requests);
    if (move === "tool") {
      return sse(
        {
          tool_calls: [
            {
              index: 0,
              id: `call_${requests}`,
              type: "function",
              function: { name: "echo", arguments: '{"text":"ping"}' },
            },
          ],
        },
        "tool_calls",
      );
    }
    if (move === "park") {
      parked?.();
      return new Promise<Response>((resolve) => {
        req.signal.addEventListener("abort", () => resolve(new Response(null, { status: 499 })));
      });
    }
    return sse({ content: ANSWER }, "stop");
  },
});
const ORIGIN = `http://127.0.0.1:${server.port}`;

afterAll(() => server.stop(true));
afterEach(() => {
  script = () => "text";
  requests = 0;
  parked = null;
});

function orgModel(): OrgModel {
  return {
    id: "preset_t",
    modelId: "upstream-model",
    apiShape: "openai-completions",
    providerId: "openai",
    pi_provider: "openai",
    pi_dialect: null,
    label: "Transcript test model",
    enabled: true,
    input: ["text"],
    contextWindow: 128_000,
    maxTokens: 4_096,
    cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
  };
}

/** A platform MCP surface of one tool, `echo`, answered in process. */
const echoTools: NonNullable<PiChatInput["buildMcpTools"]> = async () => ({
  extensionFactories: [
    (pi: ExtensionAPI) => {
      pi.registerTool({
        name: "echo",
        label: "echo",
        description: "Echo the text.",
        parameters: {
          type: "object",
          properties: { text: { type: "string" } },
          required: ["text"],
        } as never,
        execute: async (_id: string, params: { text: string }) => ({
          content: [{ type: "text" as const, text: `echo:${params.text}` }],
          details: undefined,
        }),
      } as never);
    },
  ],
  lookupTools: new Set<string>(),
  surfaceCached: false,
  close: async () => {},
});

async function runTurn(options: { abort?: AbortController; history?: TranscriptEntry[] } = {}) {
  const entries: TranscriptEntryBody[] = [];
  const usage: ChatUsageRecord[] = [];
  const slot = acquirePiChatSlot();
  expect(slot).not.toBeNull();
  const prompt: PiChatInput["prompt"] = {
    id: "1",
    kind: "message",
    role: "user",
    parts: [{ type: "text", content: "dis bonjour" }],
  };
  try {
    const outcome = await runPiChat({
      slot: slot!,
      modelBinding: createPiProxyModelBinding({
        model: orgModel(),
        origin: ORIGIN,
        mintBearer: () => "loopback",
      })!,
      presetId: "preset_t",
      modelLabel: "Transcript test model",
      orgId: "org_t",
      userId: "user_t",
      chatSessionId: "chs_t",
      history: options.history ?? [],
      prompt,
      sink: {
        append: async (entry) => {
          entries.push(entry);
          return entries.length + 1;
        },
      },
      system: "You are a helpful assistant.",
      generation: {},
      platformMcp: {
        url: `${ORIGIN}/api/mcp/o/org_t`,
        headers: {},
        organization: inertTurnSpaces([{ id: "spc_t", name: "T", role: "admin", permissions: [] }]),
      },
      buildMcpTools: echoTools,
      abortSignal: (options.abort ?? new AbortController()).signal,
      recordUsage: (record) => usage.push(record as ChatUsageRecord),
    });
    return { outcome, entries, usage };
  } finally {
    slot!.release();
  }
}

const turnEndStep = (entries: TranscriptEntryBody[]) =>
  entries.find((entry) => entry.kind === "step" && entry.type === "turn_end");
/** The closing step's data. */
const turnEnd = (entries: TranscriptEntryBody[]) =>
  (turnEndStep(entries) as { data?: Record<string, unknown> } | undefined)?.data;

describe("runPiChat records the turn in the transcript", () => {
  it("stores the answer, then the closing step", async () => {
    const { outcome, entries, usage } = await runTurn();

    expect(outcome.finishReason).toBe("stop");
    expect(outcome.answerText).toBe(ANSWER);
    const assistant = entries.filter(
      (entry) => entry.kind === "message" && entry.role === "assistant",
    );
    expect(assistant).toHaveLength(1);
    expect(JSON.stringify(assistant[0])).toContain(ANSWER);
    // The closing step is the turn's last entry.
    expect(entries.at(-1)).toEqual(turnEndStep(entries)!);
    expect(turnEnd(entries)!.finish_reason).toBe("stop");
    expect(turnEnd(entries)!.model_label).toBe("Transcript test model");
    // A proxied model is metered by the llm-proxy, never inline.
    expect(usage).toHaveLength(0);
  });

  it("stores each tool exchange between the model calls", async () => {
    script = (n) => (n === 1 ? "tool" : "text");
    const { entries } = await runTurn();

    const kinds = entries.map((entry) =>
      entry.kind === "message" ? `${entry.kind}:${entry.role}` : `${entry.kind}:${entry.type}`,
    );
    expect(kinds).toEqual([
      "message:assistant",
      "message:tool",
      "message:assistant",
      "step:turn_end",
    ]);
    expect(JSON.stringify(entries[1])).toContain("echo:ping");
    expect(turnEnd(entries)!.step_count).toBe(2);
  });

  it("closes a stopped turn as cancelled, with what it settled before the stop", async () => {
    script = (n) => (n === 1 ? "tool" : "park");
    const abort = new AbortController();
    parked = () => abort.abort();
    const { entries } = await runTurn({ abort });

    // The first model call and its tool exchange were settled before the stop.
    expect(entries.some((entry) => entry.kind === "message" && entry.role === "tool")).toBe(true);
    expect(turnEnd(entries)!.finish_reason).toBe("cancelled");
  });

  it("asks for a final answer in the same turn once the tool step budget is spent", async () => {
    script = (n) => (n <= CHAT_TOOL_STEP_BUDGET ? "tool" : "text");
    const { outcome, entries } = await runTurn();

    const reprompt = entries.find((entry) => entry.kind === "step" && entry.type === "reprompt");
    expect(reprompt).toMatchObject({
      data: { text: CHAT_FINAL_STEP_SYSTEM_PROMPT, reason: "tool_step_budget" },
    });
    expect(outcome.answerText).toBe(ANSWER);
    expect(turnEnd(entries)!.tool_step_budget_reached).toBe(true);
  });
});
