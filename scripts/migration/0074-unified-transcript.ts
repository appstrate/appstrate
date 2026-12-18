#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0

/**
 * 0074 — one transcript (#2715): every conversation stored as `chat_messages` is converted to the
 * transcript entries the chat writes now, and the `run_logs` rows are deleted. Run after the
 * release's migrations (drizzle `0137`, `0138`) and before it first serves (`pg_dump` first): it
 * refuses to boot while a conversation or a run log row is left (the `0074` entry of
 * `PENDING_DATA_SCRIPTS`, `apps/api/src/lib/boot-guards/pending-data-scripts.ts`). Why, and
 * rollback: scripts/migration/README.md, "0074".
 *
 *   set -a && . ./.env && set +a && bun scripts/migration/0074-unified-transcript.ts \
 *     [--apply] [--batch-size <conversations, 100>] [--run-logs-batch-size <rows, 10000>]
 *
 * Conversations. Each `chat_messages` row, in `seq` order, becomes entries of the conversation
 * (owner `chat_session_id`), in order:
 *
 *   - first, the pending display rewrites of `0055`, `0061`, `0067` and `0072` are applied to the
 *     row, as those scripts would have written it (each is a no-op on a row already rewritten);
 *   - a user message opens a turn (`trn_` + 32 hex, derived from the conversation and the message
 *     id, so a dry run and the apply mint the same) and becomes a `user` entry: the resume metadata
 *     first (`integration_resumed`), then its `text`, `file` and agent launch (`agent_launch`, its
 *     stored launch text, else the typed text) parts in order;
 *   - an assistant message joins the open turn (a turn of its own when none is open) and becomes,
 *     per step (`step-start`), one `assistant` entry (text, reasoning without signature, tool
 *     calls with their `lookup` stamp) then one `tool` entry per call that settled (its output, or
 *     its error text, with the presentation, duration, acted spaces and run of the call's stored
 *     metadata); the summary it made becomes a `compaction` step, anchored on the entry its kept
 *     history started at; its closing metadata becomes the `turn_end` step;
 *   - a run notice (`run_notice_<run>`) is the assistant message of its own turn of that id, with
 *     no `turn_end`, as the chat posts one now.
 *
 * Every entry is bounded as the driver bounds it and validated against the stored schema. A
 * conversation with a part no writer of the new shape has (an unknown part type, a malformed file
 * or tool part), or that yields no entry at all, is not converted: it is listed with the `seq` and
 * the reason (never content), keeps no entry, and keeps the boot refused until fixed by hand. A
 * message with nothing to show (empty text only) yields no entry and is counted. A summary whose
 * kept history the old reader could not find is dropped and counted: the next turn replays the
 * whole history, as it did. The read watermarks are rewritten from `chat_messages.seq` to the last
 * entry produced up to that message, the read one never below the answer one it was at or above.
 *
 * A conversation is converted atomically (its entries and its watermarks), and a re-run selects
 * only the conversations holding no entry: the boot guard's predicate. Conversations go by
 * `--batch-size` per transaction (`lock_timeout` 5s, `statement_timeout` 300s); `run_logs` rows by
 * `--run-logs-batch-size` per statement. Both are resumable. `chat_messages` and `run_logs` are
 * kept: the next release drops them.
 *
 * Dry run by default: converts and validates every pending conversation, counts the run log
 * rows, writes nothing. `--apply` commits, then exits 1 unless the boot guard's count is 0; a
 * second `--apply` writes nothing. Targets `DATABASE_URL` or `PGLITE_DATA_DIR`, exits 2 with
 * neither (`lib/database-target.ts`).
 */

import { parseArgs } from "node:util";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { chatMessages, chatSessions, runs, type ChatMessageContent } from "@appstrate/db/schema";
import { getErrorMessage } from "@appstrate/core/errors";
import { isAttachmentUri } from "@appstrate/core/file-uri";
import { unwrapMcpResult } from "@appstrate/core/mcp-result";
import { AGENT_PROMPT_PART_TYPE, agentPromptDataSchema } from "@appstrate/core/chat-message";
import {
  appstrateResumeSchema,
  readAppstrateToolPartMetadata,
} from "@appstrate/core/chat-turn-metadata";
import {
  boundTranscriptEntry,
  TRANSCRIPT_PART_BYTE_LIMIT,
  transcriptEntryBodySchema,
  type TranscriptEntryBody,
} from "@appstrate/core/transcript";
import { describeDatabaseTarget, exitUnlessDatabaseNamed } from "./lib/database-target.ts";
import { table } from "./lib/report-table.ts";
import { rewriteFileReads } from "./0055-chat-file-read-receipts.ts";
import { rewriteToolPartStamps } from "./0061-chat-tool-part-stamps.ts";
import { rewriteChatContent } from "./0067-chat-resume-metadata.ts";
import { rewriteRunNotice } from "./0072-chat-run-notice-links.ts";

const SCRIPT = "scripts/migration/0074-unified-transcript.ts";

/** `runNoticeTurnId`'s prefix (`packages/module-chat/src/persistence.ts`), the old message id's too. */
const NOTICE_PREFIX = "run_notice_";

type Json = Record<string, unknown>;
type MessageEntry = Extract<TranscriptEntryBody, { kind: "message" }>;
type UserPart = Extract<MessageEntry, { role: "user" }>["parts"][number];
type AssistantPart = Extract<MessageEntry, { role: "assistant" }>["parts"][number];
type ToolResponsePart = Extract<MessageEntry, { role: "tool" }>["parts"][number];

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** One stored row of a conversation. */
export interface StoredChatMessage {
  seq: number;
  messageId: string;
  content: ChatMessageContent;
}

/** An entry to store, in order, with the turn it belongs to. */
export interface PlannedEntry {
  turnId: string;
  entry: TranscriptEntryBody;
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
      /** Messages that yield no entry (nothing to show). */
      emptyMessages: number;
      /** Summaries dropped, the old reader having ignored them too. */
      droppedSummaries: ConversationProblem[];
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

class Unconvertible extends Error {}

function fail(reason: string): never {
  throw new Unconvertible(reason);
}

/**
 * A stored turn names its finish in the AI SDK's words (`tool-calls`, `content-filter`); the
 * transcript speaks OpenTelemetry's, plus the chat's own `deadline`. `other` and `unknown` said
 * nothing past "not an error", which `stop` says too.
 */
const AI_SDK_FINISH_REASONS: Readonly<Record<string, string>> = {
  stop: "stop",
  length: "length",
  "content-filter": "content_filter",
  "tool-calls": "tool_call",
  error: "error",
  deadline: "deadline",
  other: "stop",
  unknown: "stop",
};

function finishReasonOf(stored: string | undefined): string {
  return (stored && AI_SDK_FINISH_REASONS[stored]) ?? "stop";
}

/** A `data-*` part the converter has no entry for: neither the old replay nor the UI read one. */
function isInertDataPart(part: Json): boolean {
  return typeof part.type === "string" && part.type.startsWith("data-");
}

function userParts(content: ChatMessageContent): UserPart[] {
  const parts: UserPart[] = [];
  const metadata = isObject(content.metadata) ? content.metadata : {};
  const resume = isObject(metadata.appstrate) ? metadata.appstrate.resume : undefined;
  if (isObject(resume)) {
    const kept: Json = {};
    for (const key of ["packageId", "name", "icon"] as const) {
      const parsed = appstrateResumeSchema.shape[key].safeParse(resume[key]);
      if (parsed.success && parsed.data !== undefined) kept[key] = parsed.data;
    }
    parts.push({ type: "integration_resumed", ...kept });
  }
  const typed = content.parts
    .flatMap((part) => (isObject(part) && part.type === "text" ? [part.text] : []))
    .filter((text): text is string => typeof text === "string" && text.length > 0)
    .join("\n\n");
  content.parts.forEach((part, index) => {
    if (!isObject(part)) fail(`part ${index} is not an object`);
    switch (part.type) {
      case "text":
        if (typeof part.text !== "string") fail(`text part ${index} has no text`);
        if (part.text.length > 0) parts.push({ type: "text", content: part.text });
        return;
      case "file": {
        if (!isAttachmentUri(part.url)) fail(`file part ${index} has no attachment URI`);
        if (typeof part.mediaType !== "string" || !part.mediaType) {
          fail(`file part ${index} has no media type`);
        }
        const meta = isObject(part.providerMetadata) ? part.providerMetadata.appstrate : undefined;
        const size = isObject(meta) ? meta.size : undefined;
        const spaceId = isObject(meta) ? meta.spaceId : undefined;
        parts.push({
          type: "file",
          uri: part.url,
          mime_type: part.mediaType,
          ...(typeof part.filename === "string" && part.filename ? { name: part.filename } : {}),
          ...(Number.isInteger(size) && (size as number) >= 0 ? { size: size as number } : {}),
          ...(typeof spaceId === "string" && spaceId ? { spaceId } : {}),
        });
        return;
      }
      case AGENT_PROMPT_PART_TYPE: {
        const data = agentPromptDataSchema.safeParse(part.data);
        if (!data.success) fail(`agent launch part ${index} is malformed`);
        const { name, title, text } = data.data;
        parts.push({ type: "agent_launch", name, title, instructions: text ?? typed });
        return;
      }
      default:
        // A retired data part (`data-space-choice`, #2397) is inert: the old reader skipped it.
        if (isInertDataPart(part)) return;
        fail(`user part ${index} has the unknown type ${JSON.stringify(part.type)}`);
    }
  });
  return parts;
}

function toolNameOf(part: Json): string | undefined {
  if (part.type === "dynamic-tool") return typeof part.toolName === "string" ? part.toolName : "";
  if (typeof part.type === "string" && part.type.startsWith("tool-")) return part.type.slice(5);
  return undefined;
}

/** The run a successful response names, by the driver's rule (`runIdOf`). */
function runIdOf(output: unknown): string | undefined {
  const payload = unwrapMcpResult(output);
  if (!isObject(payload)) return undefined;
  const candidates = [isObject(payload.body) ? payload.body.id : undefined, payload.id];
  return candidates.find(
    (id): id is string => typeof id === "string" && id.startsWith("run_") && id.length > 4,
  );
}

/** A settled call's response part; `undefined` while the call had none (the turn died). */
function toolResponseOf(part: Json, id: string): ToolResponsePart | undefined {
  let response: unknown;
  let isError: boolean;
  switch (part.state) {
    case "output-available":
      response = part.output ?? null;
      isError = false;
      break;
    case "output-error":
      response = typeof part.errorText === "string" ? part.errorText : "";
      isError = true;
      break;
    case "output-denied": {
      const reason = isObject(part.approval) ? part.approval.reason : undefined;
      response = typeof reason === "string" ? reason : "Tool execution was denied.";
      isError = true;
      break;
    }
    default:
      return undefined;
  }
  const meta = readAppstrateToolPartMetadata(part.resultProviderMetadata);
  const duration = meta?.durationMs;
  const acted = meta?.actedSpaceIds?.filter((spaceId) => spaceId.length > 0);
  const runId = isError ? undefined : runIdOf(response);
  return {
    type: "tool_call_response",
    id,
    response,
    is_error: isError,
    ...(duration !== undefined && Number.isFinite(duration) && duration >= 0
      ? { duration_ms: Math.round(duration) }
      : {}),
    ...(acted?.length ? { acted_space_ids: acted } : {}),
    ...(meta?.presentation ? { presentation: meta.presentation } : {}),
    ...(runId ? { runId } : {}),
  };
}

interface AssistantProjection {
  entries: MessageEntry[];
  /**
   * The old projection's Pi messages of this message (`structured-session.ts` before #2715),
   * offset for offset: the index in `entries` each one became. What a summary's
   * `keptFrom.offset` ranks in.
   */
  projected: number[];
}

function assistantEntries(content: ChatMessageContent): AssistantProjection {
  const entries: MessageEntry[] = [];
  const projected: number[] = [];
  let segment: { part: Json; index: number }[] = [];
  const flush = () => {
    const parts: AssistantPart[] = [];
    const responses: ToolResponsePart[] = [];
    let oldContent = false;
    for (const { part, index } of segment) {
      if (part.type === "text" || part.type === "reasoning") {
        if (typeof part.text !== "string") fail(`${part.type} part ${index} has no text`);
        if (!part.text) continue;
        parts.push({ type: part.type, content: part.text });
        // The old projection replayed no reasoning.
        if (part.type === "text") oldContent = true;
        continue;
      }
      if (isInertDataPart(part)) continue;
      const name = toolNameOf(part);
      if (name === undefined) {
        fail(`assistant part ${index} has the unknown type ${JSON.stringify(part.type)}`);
      }
      if (!name) fail(`tool part ${index} has no tool name`);
      const id = part.toolCallId;
      if (typeof id !== "string" || !id) fail(`tool part ${index} has no call id`);
      const lookup = readAppstrateToolPartMetadata(part.callProviderMetadata)?.lookup;
      parts.push({
        type: "tool_call",
        id,
        name,
        arguments: part.input ?? {},
        ...(lookup ? { lookup } : {}),
      });
      oldContent = true;
      const response = toolResponseOf(part, id);
      if (response) responses.push(response);
    }
    segment = [];
    if (parts.length === 0) return;
    const hasCall = parts.some((part) => part.type === "tool_call");
    if (oldContent) projected.push(entries.length);
    entries.push({
      kind: "message",
      role: "assistant",
      parts,
      finish_reason: hasCall ? "tool_call" : "stop",
    });
    for (const response of responses) {
      projected.push(entries.length);
      entries.push({ kind: "message", role: "tool", parts: [response] });
    }
  };
  content.parts.forEach((part, index) => {
    if (!isObject(part)) fail(`part ${index} is not an object`);
    if (part.type === "step-start") flush();
    else segment.push({ part, index });
  });
  flush();
  return { entries, projected };
}

/**
 * The `turn_end` step's data (`pi-chat/engine.ts`) from the old `metadata.appstrate.turn`;
 * `maxStepsReached` was its one budget flag.
 */
function turnEndData(turn: Json): Json {
  const str = (value: unknown) => (typeof value === "string" && value ? value : undefined);
  const num = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) ? value : undefined;
  const pick = (entries: [string, unknown][]) =>
    Object.fromEntries(entries.filter(([, value]) => value !== undefined));
  const context = isObject(turn.context) ? turn.context : undefined;
  const contextData =
    context &&
    num(context.tokens) !== undefined &&
    num(context.window) !== undefined &&
    num(context.compactAt) !== undefined
      ? {
          tokens: context.tokens,
          window: context.window,
          compact_at: context.compactAt,
          ...(context.windowAssumed === true ? { window_assumed: true } : {}),
        }
      : undefined;
  return pick([
    ["finish_reason", finishReasonOf(str(turn.finishReason))],
    ["model_id", str(turn.modelId)],
    ["model_label", str(turn.modelLabel)],
    ["connection_label", str(turn.connectionLabel)],
    ["step_count", num(turn.stepCount)],
    ["tool_step_budget", num(turn.toolStepBudget) ?? num(turn.maxSteps)],
    [
      "tool_step_budget_reached",
      typeof turn.maxStepsReached === "boolean" ? turn.maxStepsReached : undefined,
    ],
    ["error_category", str(turn.errorCategory)],
    ["error_retryable", typeof turn.errorRetryable === "boolean" ? turn.errorRetryable : undefined],
    ["error_reason", str(turn.errorReason)],
    ["request_id", str(turn.requestId)],
    ["context", contextData],
  ]);
}

/**
 * Convert one conversation's rows (`seq` order, display rewrites applied) to the entries the chat
 * writes now. Pure: a conversation is converted whole, or not at all.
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
  let emptyMessages = 0;
  let openTurn: string | undefined;

  const plan = (turnId: string, entry: TranscriptEntryBody, keptFrom?: number) => {
    entries.push({ turnId, entry, ...(keptFrom !== undefined ? { keptFrom } : {}) });
  };

  messages.forEach((message, index) => {
    const first = entries.length;
    let projected: number[] = [];
    try {
      const { content } = message;
      if (!Array.isArray(content.parts)) fail("its parts are not a list");
      if (content.role === "user") {
        openTurn = turnIdOf(sessionId, message.messageId);
        const parts = userParts(content);
        if (parts.length > 0) {
          projected = [entries.length];
          plan(openTurn, { kind: "message", role: "user", parts });
        }
      } else if (content.role === "assistant") {
        const notice = message.messageId.startsWith(NOTICE_PREFIX);
        const turnId = notice
          ? message.messageId
          : (openTurn ??= turnIdOf(sessionId, message.messageId));
        const projection = assistantEntries(content);
        projected = projection.projected.map((offset) => first + offset);
        for (const entry of projection.entries) plan(turnId, entry);
        const metadata = isObject(content.metadata) ? content.metadata : {};
        const appstrate = isObject(metadata.appstrate) ? metadata.appstrate : {};
        const turn = !notice && isObject(appstrate.turn) ? appstrate.turn : undefined;
        if (turn && turn.summary !== undefined) {
          const anchored = summaryAnchor(turn.summary, index, { first, projected });
          if (typeof anchored === "string") {
            droppedSummaries.push({ seq: message.seq, reason: anchored });
          } else {
            plan(
              turnId,
              {
                kind: "step",
                type: "compaction",
                level: "info",
                data: {
                  summary: anchored.text,
                  tokens_before: anchored.tokensBefore,
                  kept_from_entry_id: "",
                },
              },
              anchored.entry,
            );
          }
        }
        if (turn) {
          plan(turnId, { kind: "step", type: "turn_end", level: "info", data: turnEndData(turn) });
        }
      } else {
        fail(`its role is ${JSON.stringify(content.role)}`);
      }
      if (entries.length === first) emptyMessages += 1;
    } catch (error) {
      if (!(error instanceof Unconvertible)) throw error;
      problems.push({ seq: message.seq, reason: error.message });
    }
    anchors.push({ first, projected });
    lastEntryUpTo.push(entries.length - 1);
  });

  /**
   * The entry a summary's kept history starts at, or why the old reader ignored it
   * (`resolveSummaryCheckpoint` before #2715). `current` is the carrier's own record.
   */
  function summaryAnchor(
    summary: unknown,
    carrier: number,
    current: { first: number; projected: number[] },
  ): { text: string; tokensBefore: number; entry: number } | string {
    if (!isObject(summary) || typeof summary.text !== "string" || !summary.text) {
      return "malformed summary";
    }
    const keptFrom = isObject(summary.keptFrom) ? summary.keptFrom : undefined;
    const tokensBefore = summary.tokensBefore;
    if (
      !keptFrom ||
      typeof keptFrom.messageId !== "string" ||
      !Number.isInteger(keptFrom.offset) ||
      (keptFrom.offset as number) < 0 ||
      typeof tokensBefore !== "number" ||
      tokensBefore < 0
    ) {
      return "malformed summary";
    }
    const offset = keptFrom.offset as number;
    let at = carrier;
    while (at >= 0 && messages[at]!.messageId !== keptFrom.messageId) at -= 1;
    if (at < 0) return "its kept history is not before it";
    const record = at === carrier ? current : anchors[at]!;
    if (offset < record.projected.length) {
      const entry = record.projected[offset]!;
      const anchoredOn = entries[entry]!.entry;
      if (anchoredOn.kind === "message" && anchoredOn.role === "tool") {
        return "its anchor lands on a tool result";
      }
      return { text: summary.text, tokensBefore, entry };
    }
    // The old reader accepted offset 0 of a message it projected to nothing: the history kept is
    // what follows that message's start.
    if (offset > 0) return "its anchor offset is past the message's projection";
    if (record.first >= entries.length) return "its kept history is empty";
    return { text: summary.text, tokensBefore, entry: record.first };
  }

  if (problems.length > 0) return { ok: false, problems };
  if (entries.length === 0) {
    return { ok: false, problems: [{ seq: messages[0]?.seq ?? 0, reason: "it yields no entry" }] };
  }
  for (const [index, planned] of entries.entries()) {
    const bounded = boundTranscriptEntry(planned.entry, TRANSCRIPT_PART_BYTE_LIMIT);
    const parsed = transcriptEntryBodySchema.safeParse(bounded);
    if (!parsed.success) {
      const seq = messages[lastEntryUpTo.findIndex((last) => last >= index)]?.seq ?? 0;
      const path = parsed.error.issues[0]?.path.join(".") ?? "";
      problems.push({ seq, reason: `entry ${index} is not a stored entry (${path})` });
      continue;
    }
    planned.entry = parsed.data;
  }
  if (problems.length > 0) return { ok: false, problems };
  return { ok: true, entries, lastEntryUpTo, emptyMessages, droppedSummaries };
}

class DryRunRollback extends Error {}

export interface UnifiedTranscriptResult {
  conversations: number;
  entries: number;
  emptyMessages: number;
  droppedSummaries: number;
  unconvertible: { sessionId: string; problems: ConversationProblem[] }[];
  runLogs: number;
}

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
  runLogsBatchSize?: number;
}): Promise<UnifiedTranscriptResult> {
  const { apply, out } = options;
  const batchSize = options.batchSize ?? 100;
  const runLogsBatchSize = options.runLogsBatchSize ?? 10_000;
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
    unconvertible: [],
    runLogs: 0,
  };

  /** Write one converted conversation: its entries in order, then its read watermarks. */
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
      const turnId = group[0]!.turnId;
      const written = await appendTranscriptEntries(
        { orgId: session.orgId },
        { chatSessionId: session.id, turnId },
        group.map((planned) => planned.entry),
        tx,
      );
      ids.push(...written);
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

    /** The id of the last entry up to the message a watermark `seq` named (`null`: none). */
    const pointer = (seq: number | null): number | null => {
      if (seq === null) return null;
      let at = -1;
      messages.forEach((message, index) => {
        if (message.seq <= seq) at = index;
      });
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
    for (const dropped of converted.droppedSummaries) {
      out(`  ${session.id} seq ${dropped.seq}: summary dropped (${dropped.reason})`);
    }
  }

  /** One batch of conversations after `after`, in its own transaction; returns the last id seen. */
  async function convertBatch(after: string): Promise<string | undefined> {
    let last: string | undefined;
    try {
      await db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL lock_timeout = '5s'`);
        await tx.execute(sql`SET LOCAL statement_timeout = '300s'`);
        const rows = toRows<SessionRow>(
          await tx.execute(sql`SELECT s.id, s.org_id AS "orgId",
              s.last_answer_entry_id::float8 AS answer, s.last_read_entry_id::float8 AS read
            FROM chat_sessions s
            WHERE ${UNIFIED_TRANSCRIPT.unconverted} AND s.id > ${after}
            ORDER BY s.id LIMIT ${batchSize}
            FOR UPDATE OF s`),
        );
        last = rows[rows.length - 1]?.id;
        if (rows.length === 0) return;
        const stored = await tx
          .select({
            sessionId: chatMessages.sessionId,
            seq: chatMessages.seq,
            messageId: chatMessages.messageId,
            content: chatMessages.content,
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
              content: currentContent(
                row,
                row.runSpaceId ? { orgId: session.orgId, runSpaceId: row.runSpaceId } : undefined,
              ),
            }));
          const converted = convertConversation(session.id, messages);
          if (!converted.ok) {
            result.unconvertible.push({ sessionId: session.id, problems: converted.problems });
            continue;
          }
          await writeConversation(tx, session, messages, converted);
        }
        if (!apply) throw new DryRunRollback();
      });
    } catch (error) {
      if (!(error instanceof DryRunRollback)) throw error;
    }
    return last;
  }

  let after = "";
  for (;;) {
    const last = await convertBatch(after);
    if (last === undefined) break;
    after = last;
    out(`  conversations through ${last}: ${result.conversations} converted`);
  }

  if (apply) {
    for (;;) {
      const deleted = await db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL lock_timeout = '5s'`);
        await tx.execute(sql`SET LOCAL statement_timeout = '300s'`);
        const rows = await tx.execute(sql`DELETE FROM run_logs
          WHERE id IN (SELECT id FROM run_logs ORDER BY id LIMIT ${runLogsBatchSize})
          RETURNING id`);
        return toRows(rows).length;
      });
      if (deleted === 0) break;
      result.runLogs += deleted;
      out(`  run log rows deleted: ${result.runLogs}`);
    }
  } else {
    const [row] = toRows<{ rows: number }>(
      await db.execute(sql`SELECT count(*)::int AS rows FROM run_logs`),
    );
    result.runLogs = row?.rows ?? 0;
  }

  table(
    [
      "conversations",
      "entries",
      "empty messages",
      "summaries dropped",
      "unconvertible",
      "run log rows",
    ],
    [
      [
        String(result.conversations),
        String(result.entries),
        String(result.emptyMessages),
        String(result.droppedSummaries),
        String(result.unconvertible.length),
        `${result.runLogs}${apply ? " deleted" : " to delete"}`,
      ],
    ],
  ).forEach(out);
  if (result.unconvertible.length > 0) {
    out("unconvertible conversations (nothing written; fix by hand, then re-run):");
    for (const { sessionId, problems } of result.unconvertible) {
      for (const problem of problems) out(`  ${sessionId} seq ${problem.seq}: ${problem.reason}`);
    }
  }
  if (!apply) {
    out("0074: DRY RUN — rolled back, nothing written. Re-run with --apply to commit.");
    return result;
  }
  const left = await PENDING_DATA_SCRIPTS.find((e) => e.script === SCRIPT)!.pending(db);
  out(`left for the boot guard: ${left}`);
  if (left !== 0) throw new Error(`${left} left (conversations not converted, or run log rows)`);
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
        "run-logs-batch-size": { type: "string" },
      },
      strict: true,
    });
    const apply = values.apply === true;
    const batchSize = positiveInt("--batch-size", values["batch-size"]);
    const runLogsBatchSize = positiveInt("--run-logs-batch-size", values["run-logs-batch-size"]);
    ({ closeDb } = await import("@appstrate/db/client"));
    const out = (line: string) => process.stdout.write(`${line}\n`);
    out(`0074 — ${apply ? "APPLY" : "DRY RUN"}`);
    const result = await runUnifiedTranscript({
      apply,
      out,
      ...(batchSize ? { batchSize } : {}),
      ...(runLogsBatchSize ? { runLogsBatchSize } : {}),
    });
    code = result.unconvertible.length > 0 ? 1 : 0;
  } catch (error) {
    process.stdout.write(`0074: FAILED — ${getErrorMessage(error)}\n`);
  } finally {
    await closeDb?.();
  }
  process.exit(code);
}
