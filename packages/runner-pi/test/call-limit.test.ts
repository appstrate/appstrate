// SPDX-License-Identifier: Apache-2.0

/** A loop's limit on its model calls: its tools stop one call before, and the last one answers. */

import { describe, expect, it } from "bun:test";
import { CHAT_FINAL_STEP_SYSTEM_PROMPT } from "@appstrate/core/chat-turn-metadata";
import { lastCallText, limitModelCalls, type CallLimitedSession } from "../src/call-limit.ts";
import type { LoopEnding, PiRunnerOptions } from "../src/pi-runner.ts";
import { unsafeSchema, type ExtensionFactory } from "../src/pi-sdk.ts";
import { runAgainstStub, stubGatewayModel, type StubRequest } from "./helpers.ts";
import { wireResponse } from "./wire-answers.ts";

type Turn = Parameters<NonNullable<CallLimitedSession["agent"]["finishTurn"]>>[0];

const TOOL_CALL: Turn = { toolResults: [{ toolCallId: "call_1" }] };
/** One the loop follows with no other: a plain answer, or a call that failed or was stopped. */
const LAST_CALL: Turn = { toolResults: [] };

function fakeSession(inner?: CallLimitedSession["agent"]["finishTurn"]) {
  const listeners: Array<(event: unknown) => void> = [];
  const session: CallLimitedSession = {
    setActiveToolsByName: () => {},
    subscribe: (listener) => listeners.push(listener),
    agent: { ...(inner ? { finishTurn: inner } : {}) },
  };
  return { session, emit: (event: unknown) => listeners.forEach((listener) => listener(event)) };
}

const finish = (session: CallLimitedSession, turn: Turn) =>
  session.agent.finishTurn?.(turn, undefined);

describe("limitModelCalls", () => {
  it("does not fire on a call that ends the loop by itself", async () => {
    const { session } = fakeSession();
    const limit = limitModelCalls(session, { max: 3, calls: () => 2 });
    expect(await finish(session, LAST_CALL)).toBeUndefined();
    expect(limit.reached).toBe(false);
  });

  it("does not fire when every result asks the loop to end", async () => {
    const { session, emit } = fakeSession();
    const limit = limitModelCalls(session, { max: 3, calls: () => 2 });
    emit({ type: "tool_execution_end", toolCallId: "call_1", result: { terminate: true } });
    expect(await finish(session, TOOL_CALL)).toBeUndefined();
    expect(limit.reached).toBe(false);

    // The model uses the id again, for a call that asks for nothing.
    emit({ type: "tool_execution_end", toolCallId: "call_1", result: {} });
    expect(await finish(session, TOOL_CALL)).toEqual({ action: "end" });
    expect(limit.reached).toBe(true);
  });

  it("keeps the hook it wraps", async () => {
    const seen: Turn[] = [];
    const { session } = fakeSession(async (turn) => {
      seen.push(turn);
      return { action: "continue" };
    });
    let calls = 1;
    limitModelCalls(session, { max: 3, calls: () => calls });
    expect(await finish(session, TOOL_CALL)).toEqual({ action: "continue" });
    calls = 2;
    expect(await finish(session, TOOL_CALL)).toEqual({ action: "end" });
    expect(seen).toEqual([TOOL_CALL, TOOL_CALL]);
  });
});

const look: ExtensionFactory = (pi) => {
  pi.registerTool({
    name: "look",
    label: "look",
    description: "Looks.",
    parameters: unsafeSchema<object>({ type: "object", properties: {} }),
    execute: async () => ({ content: [{ type: "text", text: "seen" }], details: undefined }),
  });
};

const toolsOf = ({ body }: StubRequest): string[] =>
  ((JSON.parse(body) as { tools?: Array<{ function: { name: string } }> }).tools ?? []).map(
    (tool) => tool.function.name,
  );

const lastMessage = ({ body }: StubRequest): string =>
  JSON.stringify((JSON.parse(body) as { messages: unknown[] }).messages.at(-1));

/** A model that calls `look` for as long as it is offered it, then answers `last`. */
async function looping(runner: Partial<PiRunnerOptions>, last: () => Response, calls = Infinity) {
  let made = 0;
  let ending: LoopEnding | undefined;
  const { requests, sink } = await runAgainstStub({
    model: stubGatewayModel("openai-completions"),
    respond: (request) =>
      toolsOf(request).includes("look") && made++ < calls
        ? wireResponse("openai-completions", {
            calls: [{ id: `call_${made}`, name: "look", arguments: {} }],
          })
        : last(),
    runner: {
      noWorkspace: true,
      extensionFactories: [look],
      modelRetry: false,
      turnEnd: (loop) => {
        ending = loop;
        return {};
      },
      ...runner,
    },
  });
  return { requests, sink, ending: ending! };
}

const answer = () => wireResponse("openai-completions", { text: "What I found." });

describe("PiRunner maxModelCalls", () => {
  it("stops the tools one call before, and closes with one that has none", async () => {
    const { requests, sink, ending } = await looping({ maxModelCalls: 4 }, answer);
    expect(requests.map(toolsOf)).toEqual([["look"], ["look"], ["look"], []]);
    expect(lastMessage(requests[3]!)).toContain(CHAT_FINAL_STEP_SYSTEM_PROMPT.slice(0, 40));
    expect(ending).toMatchObject({ finishReason: "stop", modelCalls: 4, callLimitReached: true });
    expect(sink.finalized?.status).toBe("success");
  });

  it("makes no further call when the last one still asks for a tool", async () => {
    const { requests } = await looping({ maxModelCalls: 3 }, () =>
      wireResponse("openai-completions", {
        calls: [{ id: "call_late", name: "look", arguments: {} }],
      }),
    );
    expect(requests).toHaveLength(3);
  });

  it("stays out of a loop that ends before it", async () => {
    const { requests, ending } = await looping({ maxModelCalls: 5 }, answer, 2);
    expect(requests.map(toolsOf)).toEqual([["look"], ["look"], ["look"]]);
    expect(ending).toMatchObject({ modelCalls: 3, callLimitReached: false });
  });

  it("leaves `output` alone to a last call that owes it", async () => {
    const { requests, sink } = await looping(
      {
        maxModelCalls: 3,
        outputSchema: { type: "object", properties: { found: { type: "string" } } },
      },
      () =>
        wireResponse("openai-completions", {
          calls: [{ id: "call_out", name: "output", arguments: { data: { found: "rain" } } }],
        }),
    );
    expect(requests.map(toolsOf).at(-1)).toEqual(["output"]);
    expect(lastMessage(requests.at(-1)!)).toContain(lastCallText(true).slice(0, 40));
    expect(requests).toHaveLength(3);
    expect(sink.finalized).toMatchObject({ status: "success", output: { found: "rain" } });
  });

  it("refuses a limit with no room for a tool call and its answer", async () => {
    await expect(looping({ maxModelCalls: 1 }, answer)).rejects.toThrow("at least 2");
  });
});
