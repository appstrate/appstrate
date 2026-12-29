// SPDX-License-Identifier: Apache-2.0

/**
 * How a chat turn ended, read off its `turn_end` step (`chat-messages/turn-end.ts` of the API writes it): the model
 * that answered, the failure behind it, the context measure. Lenient: a field that does not read
 * is left out, never the whole step.
 */

import { z } from "zod";
import { MODEL_ERROR_CATEGORIES, type ModelErrorCategory } from "@appstrate/core/model-error";
import {
  proposalNoticeSchema,
  runNoticeSchema,
  type ProposalNotice,
  type RunNotice,
} from "@appstrate/shared-types/chat/run-notice";

const turnEndDataSchema = z.object({
  finish_reason: z.string().catch("stop"),
  model_id: z.string().optional().catch(undefined),
  model_label: z.string().optional().catch(undefined),
  connection_label: z.string().optional().catch(undefined),
  error_category: z.enum(MODEL_ERROR_CATEGORIES).optional().catch(undefined),
  error_retryable: z.boolean().optional().catch(undefined),
  error_reason: z.string().optional().catch(undefined),
  error_integration: z.string().optional().catch(undefined),
  request_id: z.string().optional().catch(undefined),
  tool_step_budget_reached: z.boolean().optional().catch(undefined),
  run_notice: runNoticeSchema.optional().catch(undefined),
  proposal_notice: proposalNoticeSchema.optional().catch(undefined),
  context: z
    .object({
      tokens: z.number(),
      window: z.number(),
      compact_at: z.number(),
      window_assumed: z.literal(true).optional(),
    })
    .optional()
    .catch(undefined),
});

/** A turn's measure of its context: the tokens it held, the model's window, the summarizing threshold. */
export interface TurnContext {
  tokens: number;
  window: number;
  compactAt: number;
  /** The window is a default, the model declaring none. */
  windowAssumed?: true;
}

export interface ChatTurnEnd {
  /** `stop`, `error`, `cancelled`, `deadline`, … */
  finishReason: string;
  modelId?: string;
  /** Frozen at write time, so it still names a model whose org row is gone. */
  modelLabel?: string;
  connectionLabel?: string;
  errorCategory?: ModelErrorCategory;
  errorRetryable?: boolean;
  errorReason?: string;
  /** The integration the assistant requires that did not start. */
  errorIntegration?: string;
  requestId?: string;
  /** The turn was cut at its tool-step budget: its answer is partial. */
  toolStepBudgetReached?: true;
  /** The turn is a run's notice: no model answered. */
  runNotice?: RunNotice;
  /** The turn is the notice of answered changes of settings: no model answered. */
  proposalNotice?: ProposalNotice;
  context?: TurnContext;
}

/** The `data` of a `turn_end` step, read. */
export function parseTurnEnd(data: unknown): ChatTurnEnd {
  const parsed = turnEndDataSchema.safeParse(data);
  const d = parsed.success ? parsed.data : turnEndDataSchema.parse({});
  return {
    finishReason: d.finish_reason,
    ...(d.model_id ? { modelId: d.model_id } : {}),
    ...(d.model_label ? { modelLabel: d.model_label } : {}),
    ...(d.connection_label ? { connectionLabel: d.connection_label } : {}),
    ...(d.error_category ? { errorCategory: d.error_category } : {}),
    ...(d.error_retryable !== undefined ? { errorRetryable: d.error_retryable } : {}),
    ...(d.error_reason ? { errorReason: d.error_reason } : {}),
    ...(d.error_integration ? { errorIntegration: d.error_integration } : {}),
    ...(d.request_id ? { requestId: d.request_id } : {}),
    ...(d.tool_step_budget_reached ? { toolStepBudgetReached: true as const } : {}),
    ...(d.run_notice ? { runNotice: d.run_notice } : {}),
    ...(d.proposal_notice ? { proposalNotice: d.proposal_notice } : {}),
    ...(d.context
      ? {
          context: {
            tokens: d.context.tokens,
            window: d.context.window,
            compactAt: d.context.compact_at,
            ...(d.context.window_assumed ? { windowAssumed: true as const } : {}),
          },
        }
      : {}),
  };
}

/** Whether the turn is a notice, posted after a message: it is none itself. */
export const isNoticeTurn = ({ runNotice, proposalNotice }: ChatTurnEnd): boolean =>
  runNotice !== undefined || proposalNotice !== undefined;

/**
 * Errored outright, or cut by the deadline while failing: a turn cut by the wall-clock ceiling
 * can also have been failing upstream the whole time, and its category says so.
 */
export function turnFailed(turn: ChatTurnEnd | null): turn is ChatTurnEnd {
  return (
    turn?.finishReason === "error" ||
    (turn?.finishReason === "deadline" && turn.errorCategory !== undefined)
  );
}
