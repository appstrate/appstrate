#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0

/**
 * 0074 — one transcript (#2715): every conversation stored as `chat_messages` is converted to the
 * transcript entries the chat writes now (each entry keeps its message's `created_at`) and its
 * read watermarks are rewritten to entry ids. `run_logs` is left alone: nothing reads it, and the
 * release after this one drops it. Run after drizzle `0136`, before the release first serves
 * (`pg_dump` first): the `0074` entry of `PENDING_DATA_SCRIPTS` refuses the boot until then. The
 * mapping, what is lost, and rollback: scripts/migration/README.md, "Detail — one transcript".
 *
 *   set -a && . ./.env && set +a && bun scripts/migration/0074-unified-transcript.ts \
 *     [--apply] [--batch-size <conversations, 100>]
 *
 * Dry run by default: it converts, validates and WRITES, then rolls every batch back, so the report
 * is what `--apply` would do. `--apply` commits per batch, each conversation whole, and exits 1
 * unless the boot guard's count is then 0. Targets `DATABASE_URL` or `PGLITE_DATA_DIR`, exits 2
 * with neither (`lib/database-target.ts`).
 *
 * Unattended defaults (docs/NO_TRANSITIONAL_CODE.md §2). A conversation is refused only when one
 * of its entries is not a stored entry once converted (a row the chat itself could never have
 * written), or when it yields no entry while a message of it holds a part (below): it is listed,
 * nothing of it is written, and it keeps the boot refused until fixed by hand. Everything else
 * converts with a loss the report counts, per conversation:
 *   - a part or a message the live chat would not write (an unknown or malformed part, a role
 *     other than user and assistant) is dropped;
 *   - a part over the transcript's 64 KiB part limit (256 KiB for a person's message text) is
 *     bounded to its marker, as the chat bounds it, and an entry still over the store's 512 KiB
 *     entry limit has its parts bounded again until it fits, as the store bounds it: both
 *     permanent once `chat_messages` is dropped;
 *   - a conversation whose messages hold no part converts to nothing, its read pointers are
 *     cleared and its `chat_messages` rows, which hold nothing, are deleted so the boot guard stops
 *     counting it. One that yields no entry from parts (dropped, inert or empty) is unconvertible
 *     instead: deleting its rows would lose them;
 *   - a conversation whose id is not `chs_` + 32 lowercase hex digits (`SESSION_ID_PATTERN`, what
 *     the chat API accepts) is converted like any other and stays readable, but the chat accepts
 *     no new message in it. Ids are not rewritten (other tables reference them): the report lists
 *     the converted ones, and they neither fail the run nor keep the boot refused. One that cannot
 *     be converted is reported as unconvertible, whatever its id.
 */

import { parseArgs } from "node:util";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import {
  chatMessages,
  chatSessions,
  runs,
  transcriptEntries,
  type ChatMessageContent,
} from "@appstrate/db/schema";
import { toPgSafe } from "@appstrate/db/pg-safe";
import { getErrorMessage } from "@appstrate/core/errors";
import { AGENT_PROMPT_PART_TYPE, agentPromptDataSchema } from "@appstrate/core/chat-message";
import {
  appstrateResumeSchema,
  CHAT_TURN_DEADLINE_MS,
  readAppstrateToolPartMetadata,
} from "@appstrate/core/chat-turn-metadata";
import {
  boundTranscriptEntry,
  TRANSCRIPT_PART_BYTE_LIMIT,
  transcriptEntryBodySchema,
  type TranscriptEntryBody,
} from "@appstrate/core/transcript";
import { transcriptStep } from "@appstrate/afps-runtime/events";
import { fitTranscriptEntry } from "../../apps/api/src/services/state/transcript-fit.ts";
import { describeDatabaseTarget, exitUnlessDatabaseNamed } from "./lib/database-target.ts";
import { table } from "./lib/report-table.ts";
import { rewriteFileReads } from "./0055-chat-file-read-receipts.ts";
import { rewriteToolPartStamps } from "./0061-chat-tool-part-stamps.ts";
import { rewriteChatContent } from "./0067-chat-resume-metadata.ts";
import { rewriteRunNotice } from "./0072-chat-run-notice-links.ts";

const SCRIPT = "scripts/migration/0074-unified-transcript.ts";

/** The conversation id the chat API accepts (`SESSION_ID_PATTERN`, `packages/module-chat/src/session-id.ts`). */
const SESSION_ID_PATTERN = /^chs_[0-9a-f]{32}$/;

/** `runNoticeTurnId`'s prefix (`packages/module-chat/src/persistence.ts`), the old message id's too. */
const NOTICE_PREFIX = "run_notice_";

type Json = Record<string, unknown>;
type MessageEntry = Extract<TranscriptEntryBody, { kind: "message" }>;
type UserPart = Extract<MessageEntry, { role: "user" }>["parts"][number];
type AssistantPart = Extract<MessageEntry, { role: "assistant" }>["parts"][number];
type ToolResponsePart = Extract<MessageEntry, { role: "tool" }>["parts"][number];

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const field = (value: unknown, key: string): unknown => (isObject(value) ? value[key] : undefined);

export interface StoredChatMessage {
  seq: number;
  messageId: string;
  content: ChatMessageContent;
  createdAt: Date;
}

export interface PlannedEntry {
  turnId: string;
  entry: TranscriptEntryBody;
  /** The message the entry comes from, as an index in the conversation's messages. */
  message: number;
  /** A `compaction` step: the index, among the planned entries, of the entry its history keeps from. */
  keptFrom?: number;
}

export interface ConversationProblem {
  seq: number;
  reason: string;
}

export type ConvertedConversation =
  | {
      ok: true;
      entries: PlannedEntry[];
      /** Per message, index for index: the last planned entry up to and including it, or -1. */
      lastEntryUpTo: number[];
      emptyMessages: number;
      droppedSummaries: ConversationProblem[];
      /** Parts and messages the live chat would not write, left out. */
      droppedParts: number;
      /** Parts bounded to a marker by the transcript's part limit. */
      truncatedParts: number;
      /** Parts bounded again so that their entry fits the store's entry limit. */
      entryBoundedParts: number;
    }
  | { ok: false; problems: ConversationProblem[] };

/** A turn id the chat's rule allows (`trn_` + 32 hex), the same on every run of the script. */
function turnIdOf(sessionId: string, messageId: string): string {
  const hex = new Bun.CryptoHasher("sha256").update(`${sessionId}\u0000${messageId}`).digest("hex");
  return `trn_${hex.slice(0, 32)}`;
}

/** The row as the pending display scripts would have left it. */
export function currentContent(
  message: StoredChatMessage,
  notice: { orgId: string; runSpaceId: string } | undefined,
): ChatMessageContent {
  let content = rewriteChatContent(message.content);
  if (Array.isArray(content.parts)) {
    const reads = rewriteFileReads(content.parts).parts;
    content = { ...content, parts: rewriteToolPartStamps(reads).parts };
  }
  if (notice && message.messageId.startsWith(NOTICE_PREFIX)) {
    content = rewriteRunNotice(content, message.messageId.slice(NOTICE_PREFIX.length), notice);
  }
  return content;
}

/** What a conversion leaves out, counted for the report. */
interface Losses {
  dropped: number;
}

/** The AI SDK's finish reasons in the transcript's words; `other` and `unknown` said `stop`. */
const FINISH_REASONS: Readonly<Record<string, string>> = {
  stop: "stop",
  length: "length",
  "content-filter": "content_filter",
  "tool-calls": "tool_call",
  error: "error",
  deadline: "deadline",
  other: "stop",
  unknown: "stop",
};

/** A `data-*` part neither the old replay nor the UI read (`data-space-choice`, #2397). */
const isInertDataPart = (part: Json): boolean =>
  typeof part.type === "string" && part.type.startsWith("data-");

// A part's types (text, URI, media type, call id and name) are the stored schema's to check.
function userParts(content: ChatMessageContent, losses: Losses): UserPart[] {
  const parts: UserPart[] = [];
  const resume = field(field(content.metadata, "appstrate"), "resume");
  if (isObject(resume)) {
    const kept = (["packageId", "name", "icon"] as const).flatMap((key) => {
      const parsed = appstrateResumeSchema.shape[key].safeParse(resume[key]);
      return parsed.success && parsed.data !== undefined ? [[key, parsed.data]] : [];
    });
    parts.push({ type: "integration_resumed", ...Object.fromEntries(kept) });
  }
  const typed = content.parts
    .map((part) => (field(part, "type") === "text" ? field(part, "text") : undefined))
    .filter((text): text is string => typeof text === "string" && text.length > 0)
    .join("\n\n");
  content.parts.forEach((part) => {
    if (!isObject(part)) {
      losses.dropped += 1;
      return;
    }
    if (part.type === "text") {
      if (part.text !== "") parts.push({ type: "text", content: part.text as string });
    } else if (part.type === "file") {
      const meta = field(part.providerMetadata, "appstrate");
      const size = field(meta, "size");
      const spaceId = field(meta, "spaceId");
      parts.push({
        type: "file",
        uri: part.url as string,
        mime_type: part.mediaType as string,
        ...(typeof part.filename === "string" && part.filename ? { name: part.filename } : {}),
        ...(Number.isInteger(size) && (size as number) >= 0 ? { size: size as number } : {}),
        ...(typeof spaceId === "string" && spaceId ? { spaceId } : {}),
      });
    } else if (part.type === AGENT_PROMPT_PART_TYPE) {
      const data = agentPromptDataSchema.safeParse(part.data);
      if (!data.success) {
        losses.dropped += 1;
        return;
      }
      const { name, title, text } = data.data;
      parts.push({ type: "agent_launch", name, title, instructions: text ?? typed });
    } else if (!isInertDataPart(part)) {
      losses.dropped += 1;
    }
  });
  return parts;
}

/** A settled call's response part; `undefined` while the call had none (the turn died). */
function toolResponseOf(part: Json, id: string): ToolResponsePart | undefined {
  const reason = field(part.approval, "reason");
  const outcome =
    part.state === "output-available"
      ? { response: part.output ?? null, is_error: false }
      : part.state === "output-error"
        ? { response: typeof part.errorText === "string" ? part.errorText : "", is_error: true }
        : part.state === "output-denied"
          ? {
              response: typeof reason === "string" ? reason : "Tool execution was denied.",
              is_error: true,
            }
          : undefined;
  if (!outcome) return undefined;
  const meta = readAppstrateToolPartMetadata(part.resultProviderMetadata);
  const duration = meta?.durationMs;
  const acted = meta?.actedSpaceIds?.filter((spaceId) => spaceId.length > 0);
  return {
    type: "tool_call_response",
    id,
    ...outcome,
    ...(duration !== undefined && Number.isFinite(duration) && duration >= 0
      ? { duration_ms: Math.round(duration) }
      : {}),
    ...(acted?.length ? { acted_space_ids: acted } : {}),
    ...(meta?.presentation ? { presentation: meta.presentation } : {}),
  };
}

/**
 * One assistant entry per step (`step-start`), then a tool entry per settled call. `projected`:
 * the old projection's Pi messages (`structured-session.ts` before #2715), offset for offset, as
 * indices in `entries`: what a summary's `keptFrom.offset` ranks in. It replayed no reasoning.
 */
function assistantEntries(content: ChatMessageContent, losses: Losses) {
  const entries: MessageEntry[] = [];
  const projected: number[] = [];
  let segment: Json[] = [];
  const flush = () => {
    const parts: AssistantPart[] = [];
    const responses: ToolResponsePart[] = [];
    let replayed = false;
    for (const part of segment) {
      if (part.type === "text" || part.type === "reasoning") {
        if (part.text === "") continue;
        parts.push({ type: part.type, content: part.text as string });
        replayed ||= part.type === "text";
        continue;
      }
      if (isInertDataPart(part)) continue;
      const name =
        part.type === "dynamic-tool"
          ? part.toolName
          : typeof part.type === "string" && part.type.startsWith("tool-")
            ? part.type.slice(5)
            : undefined;
      if (name === undefined) {
        losses.dropped += 1;
        continue;
      }
      const id = part.toolCallId as string;
      const lookup = readAppstrateToolPartMetadata(part.callProviderMetadata)?.lookup;
      parts.push({
        type: "tool_call",
        id,
        name: name as string,
        arguments: part.input ?? {},
        ...(lookup ? { lookup } : {}),
      });
      replayed = true;
      const response = toolResponseOf(part, id);
      if (response) responses.push(response);
    }
    segment = [];
    if (parts.length === 0) return;
    if (replayed) projected.push(entries.length);
    const finish = parts.some((part) => part.type === "tool_call") ? "tool_call" : "stop";
    entries.push({ kind: "message", role: "assistant", parts, finish_reason: finish });
    for (const response of responses) {
      projected.push(entries.length);
      entries.push({ kind: "message", role: "tool", parts: [response] });
    }
  };
  for (const part of content.parts) {
    if (!isObject(part)) losses.dropped += 1;
    else if (part.type === "step-start") flush();
    else segment.push(part);
  }
  flush();
  return { entries, projected };
}

/**
 * The text the old chat appended to a turn cut by its deadline, now its `deadline` step's. Copied,
 * not imported (a script never reaches into a module): it is the text the stored rows hold.
 */
export const DEADLINE_NOTICE =
  `⏱️ Ce tour a atteint sa limite de temps (${Math.max(1, Math.round(CHAT_TURN_DEADLINE_MS / 60_000))} minutes) et a été interrompu ici.\n\n` +
  `Les runs déjà lancés ne sont pas annulés : ils continuent de s'exécuter en arrière-plan. ` +
  `Envoyez-moi un message pour que je récupère leurs résultats et reprenne le travail où il s'est arrêté.`;

/** `content` without the deadline notice the old chat appended as its last part, if it did. */
function withoutDeadlineNotice(content: ChatMessageContent): ChatMessageContent {
  const last = content.parts.at(-1);
  return field(last, "type") === "text" && field(last, "text") === DEADLINE_NOTICE
    ? { ...content, parts: content.parts.slice(0, -1) }
    : content;
}

/** The finish reason a turn's last assistant entry carries, when replay or a reader reads it there. */
function turnFinishReason(turn: Json): "error" | "length" | "content_filter" | undefined {
  const mapped = FINISH_REASONS[typeof turn.finishReason === "string" ? turn.finishReason : ""];
  return mapped === "error" || mapped === "length" || mapped === "content_filter"
    ? mapped
    : undefined;
}

/** The `turn_end` step's data (`pi-chat/engine.ts`) from the old `metadata.appstrate.turn`. */
function turnEndData(turn: Json): Json {
  const str = (value: unknown) => (typeof value === "string" && value ? value : undefined);
  const num = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) ? value : undefined;
  const bool = (value: unknown) => (typeof value === "boolean" ? value : undefined);
  const context = isObject(turn.context) ? turn.context : {};
  const measured = [context.tokens, context.window, context.compactAt].every(
    (value) => num(value) !== undefined,
  );
  const data: Json = {
    finish_reason: FINISH_REASONS[str(turn.finishReason) ?? ""] ?? "stop",
    model_id: str(turn.modelId),
    model_label: str(turn.modelLabel),
    connection_label: str(turn.connectionLabel),
    step_count: num(turn.stepCount),
    // `maxSteps` was the total cap, the tool budget plus the final model call.
    tool_step_budget:
      num(turn.toolStepBudget) ??
      (num(turn.maxSteps) === undefined ? undefined : num(turn.maxSteps)! - 1),
    tool_step_budget_reached: bool(turn.maxStepsReached),
    error_category: str(turn.errorCategory),
    error_retryable: bool(turn.errorRetryable),
    error_reason: str(turn.errorReason),
    request_id: str(turn.requestId),
    context: measured
      ? {
          tokens: context.tokens,
          window: context.window,
          compact_at: context.compactAt,
          ...(context.windowAssumed === true ? { window_assumed: true } : {}),
        }
      : undefined,
  };
  return Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined));
}

/** How many parts (or step data values) differ between an entry and its bounded form. */
function countBoundedParts(before: TranscriptEntryBody, after: TranscriptEntryBody): number {
  const pairs: [unknown, unknown][] =
    before.kind === "step"
      ? Object.keys(before.data).map((key) => [
          before.data[key],
          (after as typeof before).data[key],
        ])
      : (before.parts as unknown[]).map((part, at) => [
          part,
          ((after as typeof before).parts as unknown[])[at],
        ]);
  return pairs.filter(([a, b]) => JSON.stringify(a) !== JSON.stringify(b)).length;
}

/**
 * One conversation's rows (`seq` order, display rewrites applied) as the entries the chat writes
 * now. Pure: a conversation is converted whole, or not at all.
 */
export function convertConversation(
  sessionId: string,
  messages: readonly StoredChatMessage[],
): ConvertedConversation {
  const entries: PlannedEntry[] = [];
  const lastEntryUpTo: number[] = [];
  /** Per message: its first planned entry, and its old projection's offsets as planned entries. */
  const anchors: { first: number; projected: number[] }[] = [];
  const droppedSummaries: ConversationProblem[] = [];
  const problems: ConversationProblem[] = [];
  const losses: Losses = { dropped: 0 };
  let emptyMessages = 0;
  let truncatedParts = 0;
  let entryBoundedParts = 0;
  let openTurn: string | undefined;
  let current = 0;

  const plan = (turnId: string, entry: TranscriptEntryBody, keptFrom?: number) =>
    entries.push({
      turnId,
      entry,
      message: current,
      ...(keptFrom !== undefined ? { keptFrom } : {}),
    });

  /** The entry a summary's kept history starts at, or why the old `resolveSummaryCheckpoint` ignored it. */
  const summaryAnchor = (summary: unknown, carrier: number) => {
    const { text, tokensBefore, keptFrom }: Json = isObject(summary) ? summary : {};
    const offset = field(keptFrom, "offset") as number;
    if (
      typeof text !== "string" ||
      !text ||
      typeof field(keptFrom, "messageId") !== "string" ||
      !Number.isInteger(offset) ||
      offset < 0 ||
      typeof tokensBefore !== "number" ||
      tokensBefore < 0
    ) {
      return "malformed summary";
    }
    let at = carrier;
    while (at >= 0 && messages[at]!.messageId !== field(keptFrom, "messageId")) at -= 1;
    if (at < 0) return "its kept history is not before it";
    const { first, projected } = anchors[at]!;
    if (offset < projected.length) {
      const entry = projected[offset]!;
      const on = entries[entry]!.entry;
      if (on.kind === "message" && on.role === "tool") return "its anchor lands on a tool result";
      return { text, tokensBefore, entry };
    }
    // The old reader accepted offset 0 of a message it projected to nothing: what follows its start.
    if (offset > 0) return "its anchor offset is past the message's projection";
    if (first >= entries.length) return "its kept history is empty";
    return { text, tokensBefore, entry: first };
  };

  messages.forEach((message, index) => {
    current = index;
    const anchor = { first: entries.length, projected: [] as number[] };
    anchors.push(anchor);
    const { messageId } = message;
    let { content } = message;
    const skipped =
      !Array.isArray(content.parts) || (content.role !== "user" && content.role !== "assistant");
    if (skipped) {
      losses.dropped += 1;
    } else if (content.role === "user") {
      openTurn = turnIdOf(sessionId, messageId);
      const parts = userParts(content, losses);
      if (parts.length > 0) {
        anchor.projected = [entries.length];
        plan(openTurn, { kind: "message", role: "user", parts });
      }
    } else {
      const notice = messageId.startsWith(NOTICE_PREFIX);
      const turnId = notice ? messageId : (openTurn ??= turnIdOf(sessionId, messageId));
      const turn = notice ? undefined : field(field(content.metadata, "appstrate"), "turn");
      // The live engine writes the notice as the `deadline` step, not as the message's text.
      const deadline = isObject(turn) && turn.finishReason === "deadline";
      if (deadline) content = withoutDeadlineNotice(content);
      const projection = assistantEntries(content, losses);
      anchor.projected = projection.projected.map((offset) => anchor.first + offset);
      const finish = isObject(turn) ? turnFinishReason(turn) : undefined;
      // The turn's last assistant entry says how the turn ended, as the live writer's does.
      const lastAssistant = projection.entries.findLastIndex((e) => e.role === "assistant");
      projection.entries.forEach((entry, at) => {
        const ended = finish && at === lastAssistant && entry.role === "assistant";
        plan(turnId, ended ? { ...entry, finish_reason: finish } : entry);
      });
      if (isObject(turn)) {
        if (turn.summary !== undefined) {
          const anchored = summaryAnchor(turn.summary, index);
          if (typeof anchored === "string") {
            droppedSummaries.push({ seq: message.seq, reason: anchored });
          } else {
            const data = {
              summary: anchored.text,
              tokens_before: anchored.tokensBefore,
              kept_from_entry_id: "",
            };
            plan(turnId, transcriptStep("compaction", "info", data), anchored.entry);
          }
        }
        if (deadline) {
          const data = { message: DEADLINE_NOTICE, deadline_ms: CHAT_TURN_DEADLINE_MS };
          plan(turnId, transcriptStep("deadline", "warn", data));
        }
        plan(turnId, transcriptStep("turn_end", "info", turnEndData(turn)));
      } else if (notice && projection.entries.length > 0) {
        // Closed as the live notice closes its own turn (`appendRunNotice`).
        plan(turnId, transcriptStep("turn_end", "info", { finish_reason: "stop" }));
      }
    }
    if (!skipped && entries.length === anchor.first) emptyMessages += 1;
    lastEntryUpTo.push(entries.length - 1);
  });

  // Only messages without a part convert to nothing: deleting any other row would lose it.
  const holding = messages.find(
    ({ content }) => !Array.isArray(content.parts) || content.parts.length > 0,
  );
  if (entries.length === 0 && holding) {
    problems.push({
      seq: holding.seq,
      reason: `no part converts to an entry (${losses.dropped} dropped, the rest inert or empty)`,
    });
  }
  entries.forEach((planned, index) => {
    const parsed = transcriptEntryBodySchema.safeParse(planned.entry);
    if (parsed.success) {
      // Bounded as the chat bounds it, then fitted as the store will (it refits nothing more).
      const safe = toPgSafe(parsed.data);
      const bounded = boundTranscriptEntry(safe, TRANSCRIPT_PART_BYTE_LIMIT);
      const fitted = fitTranscriptEntry(bounded).entry;
      truncatedParts += countBoundedParts(safe, bounded);
      entryBoundedParts += countBoundedParts(bounded, fitted);
      planned.entry = fitted;
      return;
    }
    const seq = messages[planned.message]?.seq ?? 0;
    const path = parsed.error.issues[0]?.path.join(".") ?? "";
    problems.push({ seq, reason: `entry ${index} is not a stored entry (${path})` });
  });
  if (problems.length > 0) return { ok: false, problems };
  return {
    ok: true,
    entries,
    lastEntryUpTo,
    emptyMessages,
    droppedSummaries,
    droppedParts: losses.dropped,
    truncatedParts,
    entryBoundedParts,
  };
}

class DryRunRollback extends Error {}

export interface UnifiedTranscriptResult {
  conversations: number;
  entries: number;
  emptyMessages: number;
  droppedSummaries: number;
  /** Parts and messages the live chat would not write, left out. */
  droppedParts: number;
  /** Parts bounded to a marker by the transcript's part limit (permanent). */
  truncatedParts: number;
  /** Parts bounded again so that their entry fits the store's entry limit (permanent). */
  entryBoundedParts: number;
  /** Conversations of messages without parts, converted to nothing; their `chat_messages` rows are deleted. */
  emptyConversations: number;
  /** The conversations a loss touched, capped at {@link AFFECTED_LISTED}. */
  affected: {
    sessionId: string;
    truncatedParts: number;
    entryBoundedParts: number;
    droppedParts: number;
  }[];
  unconvertible: { sessionId: string; problems: ConversationProblem[] }[];
  /** Ids of the converted conversations whose id is not a {@link SESSION_ID_PATTERN} one, capped at {@link AFFECTED_LISTED}; an unconvertible one is listed with its problems instead. */
  nonConformingIds: string[];
}

const AFFECTED_LISTED = 50;

/** A conversation to convert; `answer` and `read` are still `chat_messages.seq` values. */
interface SessionRow {
  id: string;
  orgId: string;
  answer: number | null;
  read: number | null;
}

/** Rows per insert: well under the bind-parameter ceiling, whatever a conversation's length. */
const INSERT_ROWS = 500;

export async function runUnifiedTranscript(options: {
  apply: boolean;
  out: (line: string) => void;
  batchSize?: number;
}): Promise<UnifiedTranscriptResult> {
  const { apply, out, batchSize = 100 } = options;
  // Imported here: `@appstrate/db/client` opens its database on import, after the entry guard.
  const { db, toRows } = await import("@appstrate/db/client");
  const { appendTranscriptEntries } =
    await import("../../apps/api/src/services/state/transcript.ts");
  // The boot guard's own predicate: what it counts is exactly what this script converts.
  const { PENDING_DATA_SCRIPTS, UNIFIED_TRANSCRIPT } =
    await import("../../apps/api/src/lib/boot-guards/pending-data-scripts.ts");
  type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
  out(await describeDatabaseTarget());

  const result: UnifiedTranscriptResult = {
    conversations: 0,
    entries: 0,
    emptyMessages: 0,
    droppedSummaries: 0,
    droppedParts: 0,
    truncatedParts: 0,
    entryBoundedParts: 0,
    emptyConversations: 0,
    affected: [],
    unconvertible: [],
    nonConformingIds: [],
  };
  let affectedCount = 0;
  let nonConformingCount = 0;
  const timeouts = async (tx: Tx) => {
    await tx.execute(sql`SET LOCAL lock_timeout = '5s'`);
    await tx.execute(sql`SET LOCAL statement_timeout = '300s'`);
  };

  async function writeConversation(
    tx: Tx,
    session: SessionRow,
    messages: StoredChatMessage[],
    converted: Extract<ConvertedConversation, { ok: true }>,
  ): Promise<void> {
    const ids: number[] = [];
    let group: PlannedEntry[] = [];
    const flush = async () => {
      if (group.length === 0) return;
      const owner = { chatSessionId: session.id, turnId: group[0]!.turnId };
      const entries = group.map((planned) => planned.entry);
      ids.push(...(await appendTranscriptEntries({ orgId: session.orgId }, owner, entries, tx)));
      group = [];
    };
    for (const planned of converted.entries) {
      // A compaction names an entry before it by id: everything before it is written first.
      if (planned.keptFrom !== undefined) {
        await flush();
        const step = planned.entry as Extract<TranscriptEntryBody, { kind: "step" }>;
        step.data = { ...step.data, kept_from_entry_id: String(ids[planned.keptFrom]) };
      }
      if (group.length >= INSERT_ROWS || (group[0] && group[0].turnId !== planned.turnId)) {
        await flush();
      }
      group.push(planned);
    }
    await flush();

    // Each entry keeps its message's date; the insert stamped them all with now().
    const idsByMessage = new Map<number, number[]>();
    converted.entries.forEach((planned, at) => {
      idsByMessage.set(planned.message, [...(idsByMessage.get(planned.message) ?? []), ids[at]!]);
    });
    for (const [message, entryIds] of idsByMessage) {
      await tx
        .update(transcriptEntries)
        .set({ createdAt: messages[message]!.createdAt })
        .where(inArray(transcriptEntries.id, entryIds));
    }
    if (converted.entries.length === 0) {
      // Nothing replayable was stored: converted to nothing, and out of the guard's count.
      await tx.delete(chatMessages).where(eq(chatMessages.sessionId, session.id));
      result.emptyConversations += 1;
    }

    /** The id of the last entry up to the message a watermark `seq` named (`null`: none). */
    const pointer = (seq: number | null): number | null => {
      if (seq === null) return null;
      const at = messages.findLastIndex((message) => message.seq <= seq);
      const last = at < 0 ? -1 : converted.lastEntryUpTo[at]!;
      return last < 0 ? null : ids[last]!;
    };
    // `lastEntryUpTo` never decreases, so a read watermark at or past the answer stays so.
    await tx.execute(sql`UPDATE chat_sessions
      SET last_answer_entry_id = ${pointer(session.answer)},
          last_read_entry_id = ${pointer(session.read)}
      WHERE id = ${session.id}`);
    result.conversations += 1;
    result.entries += ids.length;
    result.emptyMessages += converted.emptyMessages;
    result.droppedSummaries += converted.droppedSummaries.length;
    result.droppedParts += converted.droppedParts;
    result.truncatedParts += converted.truncatedParts;
    result.entryBoundedParts += converted.entryBoundedParts;
    const { droppedParts, truncatedParts, entryBoundedParts } = converted;
    if (droppedParts > 0 || truncatedParts > 0 || entryBoundedParts > 0) {
      affectedCount += 1;
      if (result.affected.length < AFFECTED_LISTED) {
        result.affected.push({
          sessionId: session.id,
          truncatedParts,
          entryBoundedParts,
          droppedParts,
        });
      }
    }
    for (const dropped of converted.droppedSummaries) {
      out(`  ${session.id} seq ${dropped.seq}: summary dropped (${dropped.reason})`);
    }
  }

  /** One batch of conversations after `after`, in its own transaction; returns the last id seen. */
  async function convertBatch(after: string): Promise<string | undefined> {
    let last: string | undefined;
    try {
      await db.transaction(async (tx) => {
        await timeouts(tx);
        const rows = toRows<SessionRow>(
          await tx.execute(sql`SELECT s.id, s.org_id AS "orgId",
              s.last_answer_entry_id::float8 AS answer, s.last_read_entry_id::float8 AS read
            FROM chat_sessions s
            WHERE ${UNIFIED_TRANSCRIPT.unconverted} AND s.id > ${after}
            ORDER BY s.id LIMIT ${batchSize}
            FOR UPDATE OF s`),
        );
        last = rows.at(-1)?.id;
        if (rows.length === 0) return;
        const stored = await tx
          .select({
            sessionId: chatMessages.sessionId,
            seq: chatMessages.seq,
            messageId: chatMessages.messageId,
            content: chatMessages.content,
            createdAt: chatMessages.createdAt,
            runSpaceId: runs.spaceId,
          })
          .from(chatMessages)
          .innerJoin(chatSessions, eq(chatSessions.id, chatMessages.sessionId))
          .leftJoin(
            runs,
            and(
              eq(runs.orgId, chatSessions.orgId),
              sql`${runs.id} = substring(${chatMessages.messageId} from ${sql.raw(String(NOTICE_PREFIX.length + 1))})`,
            ),
          )
          .where(
            inArray(
              chatMessages.sessionId,
              rows.map((row) => row.id),
            ),
          )
          .orderBy(asc(chatMessages.sessionId), asc(chatMessages.seq));
        for (const session of rows) {
          const messages = stored
            .filter((row) => row.sessionId === session.id)
            .map((row) => ({
              seq: row.seq,
              messageId: row.messageId,
              createdAt: row.createdAt,
              content: currentContent(
                row,
                row.runSpaceId ? { orgId: session.orgId, runSpaceId: row.runSpaceId } : undefined,
              ),
            }));
          const converted = convertConversation(session.id, messages);
          if (converted.ok) {
            await writeConversation(tx, session, messages, converted);
            if (!SESSION_ID_PATTERN.test(session.id)) {
              nonConformingCount += 1;
              if (result.nonConformingIds.length < AFFECTED_LISTED) {
                result.nonConformingIds.push(session.id);
              }
            }
          } else result.unconvertible.push({ sessionId: session.id, problems: converted.problems });
        }
        if (!apply) throw new DryRunRollback();
      });
    } catch (error) {
      if (!(error instanceof DryRunRollback)) throw error;
    }
    return last;
  }

  let after: string | undefined = "";
  while ((after = await convertBatch(after)) !== undefined) {
    out(`  conversations through ${after}: ${result.conversations} converted`);
  }

  table(
    [
      "conversations",
      "entries",
      "empty messages",
      "summaries dropped",
      "parts dropped",
      "parts truncated",
      "parts bounded to fit an entry",
      "empty conversations",
      "unconvertible",
      "converted, ids the chat refuses",
    ],
    [
      [
        String(result.conversations),
        String(result.entries),
        String(result.emptyMessages),
        String(result.droppedSummaries),
        String(result.droppedParts),
        String(result.truncatedParts),
        String(result.entryBoundedParts),
        String(result.emptyConversations),
        String(result.unconvertible.length),
        String(nonConformingCount),
      ],
    ],
  ).forEach(out);
  if (affectedCount > 0) {
    const more = affectedCount > result.affected.length ? ` (first ${result.affected.length})` : "";
    out(`conversations with parts dropped or bounded: ${affectedCount}${more}`);
    for (const row of result.affected) {
      out(
        `  ${row.sessionId}: ${row.truncatedParts} truncated, ` +
          `${row.entryBoundedParts} bounded to fit an entry, ${row.droppedParts} dropped`,
      );
    }
  }
  if (result.unconvertible.length > 0) {
    out("unconvertible conversations (nothing written; fix by hand, then re-run):");
    for (const { sessionId, problems } of result.unconvertible) {
      for (const problem of problems) out(`  ${sessionId} seq ${problem.seq}: ${problem.reason}`);
    }
  }
  if (nonConformingCount > 0) {
    const more =
      nonConformingCount > result.nonConformingIds.length
        ? `, ... and ${nonConformingCount - result.nonConformingIds.length} more`
        : "";
    out(
      `converted conversations whose id the chat refuses: ${nonConformingCount}. They stay readable; the chat ` +
        `API accepts no new message in them, since a conversation id is chs_ followed by 32 ` +
        `lowercase hex digits${more}:`,
    );
    for (const sessionId of result.nonConformingIds) out(`  ${sessionId}`);
  }
  if (!apply) {
    out("0074: DRY RUN — every batch rolled back, nothing kept. Re-run with --apply to commit.");
    return result;
  }
  const left = await PENDING_DATA_SCRIPTS.find((e) => e.script === SCRIPT)!.pending(db);
  out(`left for the boot guard: ${left}`);
  if (left !== 0) throw new Error(`${left} conversations left unconverted`);
  out("0074: APPLIED — committed.");
  return result;
}

function positiveInt(name: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${name} must be a positive integer`);
  return n;
}

if (import.meta.main) {
  exitUnlessDatabaseNamed();
  let code = 1;
  let closeDb: (() => Promise<void>) | undefined;
  try {
    const { values } = parseArgs({
      args: process.argv.slice(2),
      options: {
        apply: { type: "boolean" },
        "batch-size": { type: "string" },
      },
      strict: true,
    });
    const apply = values.apply === true;
    const batchSize = positiveInt("--batch-size", values["batch-size"]);
    ({ closeDb } = await import("@appstrate/db/client"));
    const out = (line: string) => process.stdout.write(`${line}\n`);
    out(`0074 — ${apply ? "APPLY" : "DRY RUN"}`);
    const result = await runUnifiedTranscript({ apply, out, batchSize });
    code = result.unconvertible.length > 0 ? 1 : 0;
  } catch (error) {
    process.stdout.write(`0074: FAILED — ${getErrorMessage(error)}\n`);
  } finally {
    await closeDb?.();
  }
  process.exit(code);
}
