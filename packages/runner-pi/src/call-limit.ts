// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * A loop's limit on its model calls: the last one is kept for an answer, so the loop closes on what
 * it found and not in the middle of its work. The calls before it stop through pi-agent-core's
 * `finishTurn`, which the loop consults after every model call; `afterToolCall` would miss a call to
 * a tool that does not exist (any call of the tool-less last one).
 */

import { CHAT_FINAL_STEP_SYSTEM_PROMPT } from "@appstrate/core/chat-turn-metadata";
import { OUTPUT_TOOL_NAME } from "./harness-tools.ts";

/** What the last call reads. `outputOwed`: the loop's result is a call of `output`, not a text. */
export const lastCallText = (outputOwed: boolean): string =>
  outputOwed
    ? `You are on the final step budget for this run. Call \`${OUTPUT_TOOL_NAME}\` now, once, with all ` +
      "required fields, from the evidence already gathered, and mark any remaining checks as untested " +
      "where its fields allow it. Do not call any other tool, and do not reply with plain text."
    : CHAT_FINAL_STEP_SYSTEM_PROMPT;

type TurnDecision = { action: "continue" } | { action: "end" };

/** The slice of a completed model call (`AgentTurnContext`) the limit reads. */
interface FinishedTurn {
  /** One per tool call the model made; none for a call that failed or was stopped. */
  toolResults: readonly { toolCallId: string }[];
}

/** The slice of the Pi `AgentSession` the limit drives. */
export interface CallLimitedSession {
  /** The tools of the NEXT run: the agent loop takes them once, as it starts. */
  setActiveToolsByName(toolNames: string[]): void;
  subscribe(listener: (event: unknown) => void): unknown;
  agent: {
    finishTurn?(
      turn: FinishedTurn,
      signal?: AbortSignal,
    ): void | TurnDecision | Promise<void | TurnDecision | undefined>;
  };
}

export interface CallLimit {
  /** The loop was stopped before its last call, while it still called tools. */
  readonly reached: boolean;
  /** The last call alone is left. */
  spent(): boolean;
  /** The next prompt is the last call: `tools` alone, and no call after it whatever it answers. */
  openLastCall(tools: string[]): void;
}

export function limitModelCalls(
  session: CallLimitedSession,
  { max, calls }: { max: number; calls: () => number },
): CallLimit {
  let reached = false;
  let last = false;
  /** The calls whose result asked the loop to end. */
  const ended = new Set<unknown>();
  session.subscribe((event) => {
    const { type, toolCallId, result } = event as {
      type?: unknown;
      toolCallId?: unknown;
      result?: { terminate?: unknown };
    };
    if (type !== "tool_execution_end") return;
    // Some models use a call's id again.
    if (result?.terminate === true) ended.add(toolCallId);
    else ended.delete(toolCallId);
  });
  const spent = () => calls() >= max - 1;

  // Wrapped, never replaced: the session's own hook tells its extensions of the turn's end.
  const inner = session.agent.finishTurn;
  session.agent.finishTurn = async (turn, signal) => {
    const decision = await inner?.(turn, signal);
    if (last) return { action: "end" };
    // The loop goes on only after a call to tools, unless every result asked it to end.
    const ends = turn.toolResults.every(({ toolCallId }) => ended.has(toolCallId));
    if (ends || !spent()) return decision;
    reached = true;
    return { action: "end" };
  };

  return {
    get reached() {
      return reached;
    },
    spent,
    openLastCall(tools) {
      last = true;
      session.setActiveToolsByName(tools);
    },
  };
}
