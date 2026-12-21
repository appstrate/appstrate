// SPDX-License-Identifier: Apache-2.0

import { z } from "zod";
import { parseIcon } from "./appearance.ts";
import { toolPresentationSchema } from "./mcp-presentation.ts";
import type { ModelErrorCategory } from "./model-error.ts";

/**
 * The chat surface's name for {@link ModelErrorCategory} — an ALIAS, not a
 * second vocabulary. It stays because the values are persisted under this name
 * (the `error_category` of a chat turn's `turn_end` step) and
 * because out-of-tree readers import it; the rules that produce them live in
 * `./model-error.ts`, shared with the run surface.
 */
export type ChatTurnErrorCategory = ModelErrorCategory;

/**
 * Model calls one chat turn may make, the last one tool-less. A step is a model call, so a read
 * (search, describe) costs one as an action does: room for a chain of integration tools with
 * their reads and a few retries. It bounds loops and cost; the wall-clock bound is
 * {@link CHAT_TURN_DEADLINE_MS}.
 */
export const CHAT_MAX_STEPS = 30;
export const CHAT_TOOL_STEP_BUDGET = CHAT_MAX_STEPS - 1;
export const CHAT_FINAL_STEP_SYSTEM_PROMPT =
  "You are on the final step budget for this turn. Do not call tools. Give the user a concise final answer from the evidence already gathered, explicitly mark any remaining checks as untested, and ask them to continue if more tool work is needed.";

/**
 * Wall-clock ceiling for ONE chat turn — the TIME budget, as `CHAT_MAX_STEPS`
 * is the step budget. The one ceiling every child budget derives from, so a
 * child call can never be
 * granted more time than the turn hosting it (the Pi engine used to own this
 * constant privately while `START_RUN_MAX_MS` let a run wait 3× longer than
 * the whole turn).
 */
export const CHAT_TURN_DEADLINE_MS = 10 * 60_000;

/**
 * Reserve kept out of a `start_run` call's wait, so the tool-less closing step
 * (`CHAT_FINAL_STEP_SYSTEM_PROMPT`) still has room to run and the user gets an
 * answer instead of a truncation.
 */
export const CHAT_TURN_SAFETY_MARGIN_MS = 45_000;

/** Compact human duration for model-facing budget text ("4m12s", "45s"). */
function formatBudgetDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return minutes > 0 ? `${minutes}m${String(seconds).padStart(2, "0")}s` : `${seconds}s`;
}

/** `_meta` key marking the text block that carries the chat's budget note. */
const TURN_BUDGET_NOTE_META_KEY = "dev.appstrate/turn-budget";

/** The note's text block: marked structurally, and for the model alone (MCP `audience`). */
export function turnBudgetNoteBlock(text: string) {
  return {
    type: "text" as const,
    text,
    annotations: { audience: ["assistant" as const] },
    _meta: { [TURN_BUDGET_NOTE_META_KEY]: true as const },
  };
}

/** Whether a content block is the budget note, which is the model's, not the reader's. */
export function isTurnBudgetNoteBlock(block: unknown): boolean {
  const meta = (block as { _meta?: Record<string, unknown> } | null | undefined)?._meta;
  return meta?.[TURN_BUDGET_NOTE_META_KEY] === true;
}

/** A tool result (or its bare content array) without the budget note block. */
export function omitTurnBudgetNote(blocks: unknown[]): unknown[];
export function omitTurnBudgetNote(value: unknown): unknown;
export function omitTurnBudgetNote(value: unknown): unknown {
  if (Array.isArray(value)) return value.filter((b) => !isTurnBudgetNoteBlock(b));
  const content = (value as { content?: unknown } | null | undefined)?.content;
  if (Array.isArray(content) && content.some(isTurnBudgetNoteBlock)) {
    return { ...(value as object), content: omitTurnBudgetNote(content) };
  }
  return value;
}

/**
 * The budget line shown to the MODEL on every step (A5): a model that cannot see
 * its budget cannot manage it.
 *
 * Deliberately one short, stable line, placed where it cannot invalidate a
 * prompt-cache prefix (appended to a tool result, i.e. frozen into the
 * transcript once written).
 */
export function formatTurnBudgetNote(input: { remainingMs: number; stepsUsed: number }): string {
  return (
    `[turn budget] ${formatBudgetDuration(input.remainingMs)} left in this turn, ` +
    `step ${input.stepsUsed}/${CHAT_MAX_STEPS}. ` +
    `Anything not written into your reply before the turn ends is lost; ` +
    `a run still going then resumes the conversation when it ends.`
  );
}

/**
 * The integration a user message resumes the conversation after (sent once a connect card's
 * connection lands). The thread draws it as a discreet "connected" line; the text part carries the
 * instruction the model reads.
 */
export const appstrateResumeSchema = z.strictObject({
  /** Absent when the card that resumed could not tell which integration it was for. */
  packageId: z.string().min(1).optional(),
  name: z.string().max(200).optional(),
  /**
   * The `parseIcon` grammar: `lucide:` name, Iconify id (e.g. `logos:google-gmail`), `emoji:` or
   * an image URL.
   */
  icon: z
    .string()
    .max(2048)
    .refine((value) => parseIcon(value) !== null, { error: "Not an icon" })
    .optional(),
});

export type AppstrateResumeMetadata = z.infer<typeof appstrateResumeSchema>;

/**
 * The `providerMetadata.appstrate` of a tool part stored in `chat_messages.content`
 * (`callProviderMetadata` on the call, `resultProviderMetadata` on the outcome), read by the data
 * scripts that convert those rows (`scripts/migration/`); goes with the table.
 */
const appstrateToolPartMetadataSchema = z.object({
  /** Call side: the call is a lookup (a tool that only reads). */
  lookup: z.literal(true).optional().catch(undefined),
  /** Call side: the space the call's input named, when the turn can act in it. */
  spaceId: z.string().min(1).optional().catch(undefined),
  /** Result side: how a client shows the call. */
  presentation: toolPresentationSchema.optional().catch(undefined),
  /** Result side: how long the call ran. */
  durationMs: z.number().optional().catch(undefined),
  /**
   * Result side: the spaces the platform says the call acted in, the last being the target (empty:
   * organization-wide). The one copy: the stored output does not carry it.
   */
  actedSpaceIds: z.array(z.string()).optional().catch(undefined),
});

type AppstrateToolPartMetadata = z.infer<typeof appstrateToolPartMetadataSchema>;

/** The `appstrate` entry of a tool part's provider metadata; `undefined` when absent or not an object. */
export function readAppstrateToolPartMetadata(
  providerMetadata: unknown,
): AppstrateToolPartMetadata | undefined {
  if (!isRecord(providerMetadata)) return undefined;
  const parsed = appstrateToolPartMetadataSchema.safeParse(providerMetadata.appstrate);
  return parsed.success ? parsed.data : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
