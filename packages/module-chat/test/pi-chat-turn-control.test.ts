// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import {
  CHAT_FINAL_STEP_SYSTEM_PROMPT,
  CHAT_MAX_STEPS,
  CHAT_TOOL_STEP_BUDGET,
} from "@appstrate/core/chat-turn-metadata";
import {
  createStepCapController,
  type FinishedTurn,
  type PiChatToolLoopSession,
  type TurnDecision,
} from "../src/pi-chat/turn-control.ts";

/** Minimal stand-in for the Pi `AgentSession` slice the step cap drives. */
function fakeSession(inner?: PiChatToolLoopSession["agent"]["finishTurn"]) {
  const calls = { activeTools: null as string[] | null, prompts: [] as string[] };
  const session: PiChatToolLoopSession = {
    setActiveToolsByName: (toolNames) => {
      calls.activeTools = toolNames;
    },
    prompt: async (message) => {
      calls.prompts.push(message);
    },
    agent: { finishTurn: inner },
  };
  return { session, calls };
}

/** No result asks the loop to end: what one that does changes is in the live engine suite. */
const asksToEnd = () => false;

/** A completed model call: one asking for a tool, or a plain answer. */
function modelCall(stopReason: "toolUse" | "stop" | "error" | "aborted" = "toolUse"): FinishedTurn {
  const text = { type: "text" };
  return {
    message: { stopReason, content: stopReason === "stop" ? [text] : [text, { type: "toolCall" }] },
    toolResults: stopReason === "toolUse" ? [{ toolCallId: "call_1" }] : [],
  };
}

/**
 * Drive a synthetic run of a model that asks for a tool on every call: each
 * iteration is one model call, and the run stops when `finishTurn` answers
 * `end` — the same contract pi-agent-core's `runLoop` applies.
 */
async function runToolLoop(session: PiChatToolLoopSession, onModelCall: () => void, max: number) {
  let modelCalls = 0;
  for (let i = 0; i < max; i++) {
    onModelCall();
    modelCalls += 1;
    const decision = await session.agent.finishTurn?.(modelCall(), undefined);
    if (decision?.action === "end") break;
  }
  return modelCalls;
}

describe("createStepCapController", () => {
  it("stops the tool loop at the budget and closes with one tool-less call", async () => {
    let modelCalls = 0;
    const { session, calls } = fakeSession();
    const cap = createStepCapController({ modelCallCount: () => modelCalls, asksToEnd });
    cap.attach(session);

    // Left alone the loop would run far past the cap (the audited incident).
    const looped = await runToolLoop(session, () => (modelCalls += 1), 40);

    expect(looped).toBe(CHAT_TOOL_STEP_BUDGET);
    expect(cap.fired()).toBe(true);

    await cap.runFinalStep(session);
    expect(calls.activeTools).toEqual([]);
    expect(calls.prompts).toEqual([CHAT_FINAL_STEP_SYSTEM_PROMPT]);

    // The closing run: a model that still asks for a tool gets no second call.
    const closing = await runToolLoop(session, () => (modelCalls += 1), 40);

    expect(closing).toBe(1);
    expect(modelCalls).toBe(CHAT_MAX_STEPS);
  });

  it("stays inert on a turn that ends before the budget", async () => {
    let modelCalls = 0;
    const { session, calls } = fakeSession();
    const cap = createStepCapController({ modelCallCount: () => modelCalls, asksToEnd });
    cap.attach(session);

    await runToolLoop(session, () => (modelCalls += 1), 3);

    expect(cap.fired()).toBe(false);
    expect(calls.activeTools).toBeNull();
    expect(calls.prompts).toEqual([]);
  });

  it.each(["stop", "error", "aborted"] as const)(
    "does not fire on a call that ends the run by itself at the budget (%s)",
    async (stopReason) => {
      const { session } = fakeSession();
      const cap = createStepCapController({ modelCallCount: () => 2, budget: 2, asksToEnd });
      cap.attach(session);

      expect(await session.agent.finishTurn?.(modelCall(stopReason), undefined)).toBeUndefined();
      expect(cap.fired()).toBe(false);
    },
  );

  it("preserves the hook it wraps (extension turn_end boundary)", async () => {
    let modelCalls = 0;
    const seen: FinishedTurn[] = [];
    const inner = async (turn: FinishedTurn): Promise<TurnDecision> => {
      seen.push(turn);
      return { action: "continue" };
    };
    const { session } = fakeSession(inner);
    const cap = createStepCapController({ modelCallCount: () => modelCalls, budget: 2, asksToEnd });
    cap.attach(session);
    const [first, second] = [modelCall(), modelCall()];

    modelCalls = 1;
    expect(await session.agent.finishTurn?.(first, undefined)).toEqual({ action: "continue" });

    modelCalls = 2;
    expect(await session.agent.finishTurn?.(second, undefined)).toEqual({ action: "end" });
    expect(seen).toEqual([first, second]);
  });
});
