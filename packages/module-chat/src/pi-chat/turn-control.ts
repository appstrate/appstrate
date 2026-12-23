// SPDX-License-Identifier: Apache-2.0

/**
 * Stop the tool loop at CHAT_TOOL_STEP_BUDGET, then make one final model call
 * without tools using CHAT_FINAL_STEP_SYSTEM_PROMPT so the user receives a synthesis.
 * Both stops go through pi-agent-core's `finishTurn`, which the loop consults after
 * every model call. `afterToolCall` runs only for a tool that executed: a call to a
 * tool that does not exist (any call of the tool-less final step) skips it.
 * Deadline and explicit-stop handling live in ./pi-turn-closure.ts.
 */

import {
  CHAT_FINAL_STEP_SYSTEM_PROMPT,
  CHAT_TOOL_STEP_BUDGET,
} from "@appstrate/core/chat-turn-metadata";

/** Decision of pi-agent-core's `finishTurn` hook: `end` ends the run with no further model call. */
export type TurnDecision = { action: "continue" } | { action: "end" };

/** The slice of a completed model call (`AgentTurnContext`) the step cap reads. */
export interface FinishedTurn {
  message: { stopReason?: string; content: readonly { type: string }[] };
  toolResults: readonly { toolCallId: string }[];
}

/** The slice of the Pi `AgentSession` the step cap drives. */
export interface PiChatToolLoopSession {
  /** Restrict the tools exposed on the NEXT run (`[]` = tool-less). */
  setActiveToolsByName(toolNames: string[]): void;
  prompt(message: string, options?: { expandPromptTemplates?: boolean }): Promise<void>;
  agent: {
    finishTurn?: (turn: FinishedTurn, signal?: AbortSignal) => Promise<TurnDecision | undefined>;
  };
}

/** Structural view of the Pi session the engine drives (see `engine.ts`). */
export interface PiChatSession extends PiChatToolLoopSession {
  /**
   * Returns the DETACH handle. Declaring it `void` here (which it was) threw
   * the handle away at the type level, so the engine could not release the
   * subscription when the turn ended and a late Pi event still reached a
   * closed stream writer — a `TypeError: Invalid state` thrown from outside
   * any caller's try/catch.
   */
  subscribe(cb: (event: unknown) => void): () => void;
  abort?(): Promise<void>;
  dispose?(): void;
}

interface StepCapController {
  /** Wrap the session's `finishTurn` hook so the run stops at the budget. */
  attach(session: PiChatToolLoopSession): void;
  /** Whether the cap actually fired (never true by arithmetic alone). */
  fired(): boolean;
  /** The single tool-less closing model call. */
  runFinalStep(session: PiChatToolLoopSession): Promise<void>;
}

export function createStepCapController(options: {
  /** Model calls completed so far in this turn (`TranscriptDriver.modelCalls`). */
  modelCallCount: () => number;
  /** Whether a call's result asked the loop to end (`PiToolResult.terminate`). */
  asksToEnd: (toolCallId: string) => boolean;
  /** Model calls allowed to use tools. Defaults to the shared chat budget. */
  budget?: number;
}): StepCapController {
  const budget = options.budget ?? CHAT_TOOL_STEP_BUDGET;
  let fired = false;
  let closing = false;

  return {
    attach(session) {
      // Wrap (never replace) the hook AgentSession installed: it dispatches the
      // `turn_end` boundary to extensions, and dropping it would silence them.
      const inner = session.agent.finishTurn;
      session.agent.finishTurn = async (turn, signal) => {
        const decision = await inner?.(turn, signal);
        // The closing call is the turn's last, whatever the model answered.
        if (closing) return { action: "end" };
        const { stopReason, content } = turn.message;
        // The loop exits on a failed call whatever the decision: it is not the cap.
        if (stopReason === "error" || stopReason === "aborted") return decision;
        // The cap fires only on a call the loop would follow with another.
        const asksForTools = content.some((block) => block.type === "toolCall");
        const ends =
          !asksForTools ||
          turn.toolResults.every(({ toolCallId }) => options.asksToEnd(toolCallId));
        if (ends || options.modelCallCount() < budget) return decision;
        fired = true;
        return { action: "end" };
      };
    },
    fired: () => fired,
    async runFinalStep(session) {
      // Tools are snapshotted per run by the agent loop, so they can only be
      // dropped between runs — which is precisely what this closing call is.
      closing = true;
      session.setActiveToolsByName([]);
      await session.prompt(CHAT_FINAL_STEP_SYSTEM_PROMPT);
    },
  };
}
