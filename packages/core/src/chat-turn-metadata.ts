// SPDX-License-Identifier: Apache-2.0

import { z } from "zod";
import { packageTypeEnum } from "@afps-spec/schema";
import { toolPresentationSchema } from "./mcp-presentation.ts";
import type { ModelErrorCategory, ModelErrorReason } from "./model-error.ts";

/**
 * The chat surface's name for {@link ModelErrorCategory} — an ALIAS, not a
 * second vocabulary. It stays because the values are persisted under this name
 * (`AppstrateTurnMetadata.errorCategory`, on immutable chat messages) and
 * because out-of-tree readers import it; the rules that produce them live in
 * `./model-error.ts`, shared with the run surface.
 */
export type ChatTurnErrorCategory = ModelErrorCategory;

/**
 * `deadline` is Appstrate's own reason (no provider emits it): the turn was cut
 * by the engine's wall-clock ceiling. It exists so a timed-out turn stops being
 * disguised as the provider reason of its last completed step (typically
 * `tool-calls`), which made a silent truncation indistinguishable from a normal
 * tool step.
 */
export type ChatTurnFinishReason =
  "stop" | "length" | "content-filter" | "tool-calls" | "error" | "other" | "deadline" | "unknown";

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
 * constant privately while `RUN_AND_WAIT_MAX_MS` let a run wait 3× longer than
 * the whole turn).
 */
export const CHAT_TURN_DEADLINE_MS = 10 * 60_000;

/**
 * Reserve subtracted from the turn's remaining time before handing a budget to
 * a child call, so the tool-less closing step (`CHAT_FINAL_STEP_SYSTEM_PROMPT`)
 * still has room to run and the user gets an answer instead of a truncation.
 */
export const CHAT_TURN_SAFETY_MARGIN_MS = 45_000;

/**
 * Launch floor for a run started from a chat turn. Measured: cold start is
 * ~800 ms under docker, but the fastest run that actually COMPLETED in the
 * audited session took 43 s. Below this, launching means paying for a run whose
 * result is thrown away when the turn ends — refuse instead.
 */
export const CHAT_MIN_RUN_BUDGET_MS = 90_000;

/**
 * Remaining turn time a launch actually requires — THE number every
 * model-facing message must quote.
 *
 * {@link computeTurnRunBudget} spends {@link CHAT_TURN_SAFETY_MARGIN_MS} before
 * comparing against {@link CHAT_MIN_RUN_BUDGET_MS}, so the bare floor is not the
 * gate: a message quoting it tells a model with 1m50s left that it may launch,
 * and the gate then refuses it. Derived once here because the same wrong number
 * has already been written twice independently (the budget note and the refusal
 * payload) — two texts restating the arithmetic drift, one constant cannot.
 */
export const CHAT_LAUNCH_THRESHOLD_MS = CHAT_MIN_RUN_BUDGET_MS + CHAT_TURN_SAFETY_MARGIN_MS;

/** Time budget a chat turn can still hand to a child call. */
export interface TurnRunBudget {
  /** Milliseconds left before the turn's own ceiling (never negative). */
  remainingMs: number;
  /** Milliseconds a child call may consume: `remainingMs` minus the reserve. */
  maxMs: number;
  /** Whether a run may be launched at all (`maxMs >= CHAT_MIN_RUN_BUDGET_MS`). */
  launchable: boolean;
}

/**
 * THE budget arithmetic — the single place the deadline is turned into a child
 * budget, used by the chat engine (deadline propagation: an absolute
 * timestamp descends, every caller derives its own remaining slice from it, and
 * the whole subtree dies at the same instant).
 */
export function computeTurnRunBudget(turnDeadlineAt: number, now: number): TurnRunBudget {
  const remainingMs = Math.max(0, turnDeadlineAt - now);
  const maxMs = Math.max(0, remainingMs - CHAT_TURN_SAFETY_MARGIN_MS);
  const launchable = maxMs >= CHAT_MIN_RUN_BUDGET_MS;
  return { remainingMs, maxMs, launchable };
}

/** Compact human duration for model-facing budget text ("4m12s", "45s"). */
export function formatBudgetDuration(ms: number): string {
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
 * The budget line shown to the MODEL on every step (A5). A model that cannot
 * see its budget cannot manage it — the audited turn launched a ~2-minute
 * compilation with 22 seconds left on the clock.
 *
 * Deliberately one short, stable line, placed where it cannot invalidate a
 * prompt-cache prefix (appended to a tool result, i.e. frozen into the
 * transcript once written).
 *
 * The launch threshold it quotes is derived from {@link computeTurnRunBudget},
 * NOT restated: the gate spends `CHAT_TURN_SAFETY_MARGIN_MS` of the remaining
 * time before comparing against `CHAT_MIN_RUN_BUDGET_MS`, so a note advertising
 * the bare minimum would tell a model with 1m50s left that it may launch and
 * then refuse it. A model arbitrating on the wrong number is worse than one
 * shown no number at all — that is the whole point of A5.
 */
export function formatTurnBudgetNote(input: { remainingMs: number; stepsUsed: number }): string {
  const launchThreshold = formatBudgetDuration(CHAT_LAUNCH_THRESHOLD_MS);
  return (
    `[turn budget] ${formatBudgetDuration(input.remainingMs)} left in this turn, ` +
    `step ${input.stepsUsed}/${CHAT_MAX_STEPS}. ` +
    `A run_and_wait launch needs at least ${launchThreshold} left or it is refused; ` +
    `anything not written into your reply before the turn ends is lost.`
  );
}

export interface AppstrateTurnMetadata {
  finishReason?: ChatTurnFinishReason;
  /**
   * Stable, provider-neutral class for retry UI + telemetry.
   *
   * OPTIONAL because it is stamped only on a turn that actually carried an
   * error: `buildPiTurnMetadata` (`pi-chat/pi-turn-closure.ts`) derives it from
   * the classified `ClientTurnError`, and the ordinary turn — the one that
   * simply finished — has none. So a reader indexing a table by this field must
   * carry a default for the common case, not for a historical one; the client
   * degrades a category-less turn to `unknown` rather than rendering raw
   * upstream text.
   */
  errorCategory?: ChatTurnErrorCategory;
  /** Whether retrying later may succeed without changing the request. */
  errorRetryable?: boolean;
  /**
   * The structured cause the provider named, beside {@link errorCategory}
   * (`ModelErrorReason`, `./model-error.ts`). Stamped only when the failure
   * named a known one; it picks the sentence and never changes the category
   * nor `errorRetryable`. Unvalidated JSONB: a reader meeting a value it has no
   * sentence for falls back to the category's sentence.
   */
  errorReason?: ModelErrorReason;
  /** Public platform request id when the upstream envelope exposed one. */
  requestId?: string;
  stepCount: number;
  maxSteps: number;
  toolStepBudget?: number;
  toolStepBudgetReached?: boolean;
  maxStepsReached: boolean;
  lastToolName?: string;
  /**
   * Which model answered: `modelId` is the org-model preset id (it may dangle
   * once that model is gone), `modelLabel` the display name frozen at write
   * time. A turn the engine did not close carries neither. It badges the
   * message and pre-selects the conversation's model, but is never fed back to
   * the engine: the history projection stamps `HISTORY_MODEL_SENTINEL` so Pi's
   * `isSameModel` fails; a real id there would break replay across a model switch.
   */
  modelId?: string;
  modelLabel?: string;
  /**
   * Name, frozen at write time, of the model connection that served the turn; absent when
   * none did and for a built-in or aliased model.
   */
  connectionLabel?: string;
  /** The context of the turn's last settled model call; absent when no call settled. */
  context?: AppstrateTurnContext;
  /**
   * The summary the engine made during this turn, absent when it made none. Beside `context`, not
   * in it: a turn that summarized and then failed before any call settled still carries it.
   */
  summary?: AppstrateTurnSummary;
}

/** The context a turn's last settled model call carried, never summed over the turn's calls. */
export interface AppstrateTurnContext {
  /** Pi's `calculateContextTokens` of that call (input, output and cache together). */
  tokens: number;
  /** Window the engine ran the turn against, its fallback included. */
  window: number;
  /** Size past which the engine summarizes the history (`window - reserveTokens`). */
  compactAt: number;
  /** The model declares no window: `window` is the engine's fallback, not a known size. */
  windowAssumed?: true;
}

/**
 * A summary of the history and where the history kept beside it starts. Later turns on the same
 * branch replay the summary, then the history from `keptFrom`, instead of the whole history.
 */
export interface AppstrateTurnSummary {
  text: string;
  /**
   * The first message kept: a branch message id and the rank, within that message's projection
   * into engine messages, of the first one kept (an assistant message projects one per step).
   */
  keptFrom: { messageId: string; offset: number };
  /** Context size the engine measured before summarizing. */
  tokensBefore: number;
}

/**
 * The integration a user message resumes the conversation after: the chat sends it once a connect
 * card's connection lands. It stands in for the message's text in the thread (a discreet
 * "connected" line); the text part still carries the instruction the model reads. camelCase like
 * `appstrate.turn` (CASING_CONVENTIONS 4o).
 */
export const appstrateResumeSchema = z.strictObject({
  /** Absent when the card that resumed could not tell which integration it was for. */
  packageId: z.string().min(1).optional(),
  name: z.string().optional(),
  /** Iconify id (e.g. `logos:google-gmail`) or an image URL. */
  icon: z.string().optional(),
});

export type AppstrateResumeMetadata = z.infer<typeof appstrateResumeSchema>;

/** What a USER message's `metadata.appstrate` may hold: the resume, and nothing else. */
export const userMessageAppstrateMetadataSchema = z.strictObject({
  resume: appstrateResumeSchema,
});

/** The resume a message's `metadata.appstrate.resume` carries; `null` when absent or malformed. */
export function resumeFromMessage(message: unknown): AppstrateResumeMetadata | null {
  return parseResume(rawResumeOf(message));
}

/** A raw `appstrate.resume` value as the resume it is; `null` when it is none. */
export function parseResume(raw: unknown): AppstrateResumeMetadata | null {
  const parsed = appstrateResumeSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** The raw `metadata.appstrate.resume` value (reference-stable, for state selectors). */
export function rawResumeOf(message: unknown): unknown {
  if (!isRecord(message) || message.role !== "user") return undefined;
  const metadata = isRecord(message.metadata) ? message.metadata : null;
  const appstrate = metadata && isRecord(metadata.appstrate) ? metadata.appstrate : null;
  return appstrate?.resume;
}

export interface ChatMessageMetadata {
  appstrate?: {
    turn?: AppstrateTurnMetadata;
    resume?: AppstrateResumeMetadata;
  };
  [key: string]: unknown;
}

/**
 * What the chat stamps on an AI SDK tool part under `providerMetadata.appstrate`, persisted in
 * `chat_messages.content` (`callProviderMetadata` on the call, `resultProviderMetadata` on the
 * outcome, a failure's included). One shape, each side filling its own fields; camelCase like
 * `appstrate.turn` (CASING_CONVENTIONS 4o), but `presentation` is the MCP wire object, carried as is.
 */
/**
 * What a tool call IS, stamped by the server from its name and input as soon as the input is
 * complete: the UI picks its component by it and never by tool name or operation id.
 */
const toolCallKindSchema = z.discriminatedUnion("kind", [
  /** A connect kickoff; `packageId` is the integration it connects. */
  z.strictObject({ kind: z.literal("connect"), packageId: z.string().min(1) }),
  /** An operation that launches a run (`invoke_operation`). */
  z.strictObject({ kind: z.literal("run_launch") }),
  /** The `run_and_wait` tool: a run's line of its own. */
  z.strictObject({ kind: z.literal("run_and_wait") }),
  /** A create operation: its result names the package it created, of this type. */
  z.strictObject({ kind: z.literal("package_created"), packageType: packageTypeEnum }),
  /** A package bundle import: its result names the root package and its type. */
  z.strictObject({ kind: z.literal("package_imported") }),
]);

export type AppstrateToolCallKind = z.infer<typeof toolCallKindSchema>;

const appstrateToolPartMetadataSchema = z.object({
  /** Call side: what the call is (see {@link toolCallKindSchema}). */
  callKind: toolCallKindSchema.optional().catch(undefined),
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

export type AppstrateToolPartMetadata = z.infer<typeof appstrateToolPartMetadataSchema>;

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

export function mergeTurnMetadata(
  existing: unknown,
  turn: AppstrateTurnMetadata,
): ChatMessageMetadata {
  const root = isRecord(existing) ? existing : {};
  const appstrate = isRecord(root.appstrate) ? root.appstrate : {};
  return {
    ...root,
    appstrate: {
      ...appstrate,
      turn,
    },
  };
}

export function turnMetadataFromMessage(message: unknown): AppstrateTurnMetadata | null {
  if (!isRecord(message)) return null;
  const metadata = isRecord(message.metadata) ? message.metadata : null;
  const appstrate = metadata && isRecord(metadata.appstrate) ? metadata.appstrate : null;
  const turn = appstrate && isRecord(appstrate.turn) ? appstrate.turn : null;
  if (!turn) return null;
  // The shape gate is the three step counters. It used to also require an
  // `engine` string, which was the only reader that field ever had — the check
  // existed because the field existed. Rows written before the chat unified on
  // one engine still carry it; an unread extra key decodes fine, so nothing had
  // to be rewritten or deleted when it went away.
  if (typeof turn.stepCount !== "number") return null;
  if (typeof turn.maxSteps !== "number") return null;
  if (typeof turn.maxStepsReached !== "boolean") return null;
  return turn as unknown as AppstrateTurnMetadata;
}

/**
 * Did this turn stop because it ran out of budget?
 *
 * One field answers it. `maxStepsReached` is what the single writer sets
 * (`pi-turn-closure.ts`, from `input.stepCapReached`) and it is the SHAPE GATE
 * above — every historical writer emitted it, which is why the gate can require
 * it.
 *
 * This used to read `maxStepsReached || toolStepBudgetReached`, for rows
 * written before the chat unified on one engine. The second arm reached less
 * than it appeared to: the gate already rejects a turn carrying
 * `toolStepBudgetReached` alone, so the only rows it could speak for were those
 * carrying both with `maxStepsReached: false`. Those were folded by
 * `scripts/migration/0006-chat-turn-step-cap-fold.sql`, and the read is one
 * form again (`docs/NO_TRANSITIONAL_CODE.md` §1).
 */
export function turnLimitReached(message: unknown): boolean {
  return Boolean(turnMetadataFromMessage(message)?.maxStepsReached);
}
