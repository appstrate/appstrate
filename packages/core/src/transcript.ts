// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * One transcript for chat turns and agent runs: the entries a loop records, the shape a runner
 * sends, the row body the platform stores and what the API serves.
 *
 * Roles, part types and finish reasons take the OpenTelemetry GenAI names (`tool_call`,
 * `tool_call_response`, `finish_reason`); what those conventions do not cover is a `step` entry
 * with a type of ours. The shape carries no version: every schema is strict, and a reader skips
 * an entry it cannot read, so adding a step type or a field is a change older readers skip.
 *
 * Turns. A turn is one input from outside (a person's message; a run's launch by a person, a
 * schedule or an API caller) and everything the agent does until it settles. A run has exactly one
 * turn, whose id is the run id; a chat message is a run, so the `user` entry and every entry
 * answering it carry that id. A notice the platform posts into a conversation outside any turn (a
 * run that finished after its turn, an answer to a proposed change of settings) is a turn of its own,
 * `run_notice_` + the run id or `proposal_notice_` + the proposal id. A prompt the platform injects
 * into a loop (a run's output re-prompt or deadline nudge, the chat's final step) opens no turn: it
 * is a `reprompt` step of the turn it serves, never a `user` message. A chat turn the platform
 * starts because runs ended, or because the person answered a proposed change of settings, opens on
 * one too ({@link RUNS_ENDED_REASON}, {@link PROPOSAL_ANSWERED_REASON}).
 *
 * System instructions. A run's transcript holds one `system` message: the instructions its
 * model is given apart from the conversation (OpenTelemetry's `gen_ai.system_instructions`), once,
 * however many requests carry them; its `user` message is then the run's task alone. It opens the
 * transcript, but for the application's results (`tool` messages) to the calls the run before
 * handed over, which come first: they belong right after those calls. A
 * conversation records none: the chat's system prompt is the assistant's server-side
 * configuration, rebuilt every turn, not the conversation's history, and the store refuses a
 * `system` message on a conversation.
 *
 * Provider state. The `signature` of a reasoning part (the provider's opaque proof, or the
 * encrypted payload of a fully redacted block), a text (its item on the wire) or a tool call, and
 * the `effort` a message was asked for, are stored so the loop can hand the conversation back to
 * the model as it was, and never leave the server: the API serves
 * {@link publicTranscriptEntrySchema}, which {@link toPublicTranscriptEntry} produces.
 */

import { z } from "zod";
import { boundContent, boundText, isCutText } from "./bounded-content.ts";
import { isAttachmentUri } from "./file-uri.ts";
import { toolPresentationSchema } from "./mcp-presentation.ts";
import { answeredAgentShape, askedQuestions, type AskedQuestion } from "./question.ts";
import { tokenUsageSchema } from "./token-usage.ts";

/** `reason` of the `reprompt` step opening a chat turn that runs the conversation launched woke. */
export const RUNS_ENDED_REASON = "runs_ended";

/**
 * `reason` of the `reprompt` step opening a chat turn on the person's answer to a change of settings
 * their assistant proposed. With ended runs to tell too, the turn opens on {@link RUNS_ENDED_REASON}.
 */
export const PROPOSAL_ANSWERED_REASON = "proposal_answered";

/** `reason` of the `reprompt` step opening a message whose person answered a question on its card. */
export const QUESTION_ANSWERED_REASON = "question_answered";

/**
 * Multiple of the part budget a `user` entry's text parts get. The API serves parts of 64 KiB: a
 * message of `AGENT_MESSAGE_MAX_BYTES`, exactly 4 times that, is therefore served whole.
 */
const USER_TEXT_BUDGET_FACTOR = 4;

/** Byte limit of one stored entry: within it an entry is kept whole ({@link fitTranscriptEntry}). */
export const TRANSCRIPT_ENTRY_BYTE_LIMIT = 512 * 1024;

const MIN_PART_BYTES = 256;

/** The part budgets of an entry over the limit, halved down to {@link MIN_PART_BYTES}. */
const PART_BUDGETS: number[] = [];
for (let bytes = TRANSCRIPT_ENTRY_BYTE_LIMIT / 2; bytes >= MIN_PART_BYTES; bytes /= 2) {
  PART_BUDGETS.push(bytes);
}

const textPartSchema = z.strictObject({ type: z.literal("text"), content: z.string() });
/** An assistant's text; `signature`: what names it to the provider that wrote it. */
const storedTextPartSchema = textPartSchema.extend({ signature: z.string().min(1).optional() });

const reasoningShape = {
  type: z.literal("reasoning"),
  content: z.string(),
  /** The provider withheld the reasoning: `content` is empty or a placeholder. */
  redacted: z.literal(true).optional(),
};
const storedReasoningPartSchema = z.strictObject({
  ...reasoningShape,
  signature: z.string().min(1).optional(),
});
const publicReasoningPartSchema = z.strictObject(reasoningShape);

const toolCallPartSchema = z.strictObject({
  type: z.literal("tool_call"),
  id: z.string().min(1),
  name: z.string().min(1),
  arguments: z.unknown(),
  /** How a reader draws the call, when it is known as the call is made. */
  presentation: toolPresentationSchema.optional(),
  /**
   * The tool only looks things up (a read, a search): known when the call is made, so a reader
   * can fold the call among the consultations before its response lands.
   */
  lookup: z.literal(true).optional(),
  /**
   * The tool is the calling application's (`@appstrate/core/client-tools`). Of a run that
   * succeeded, such a call with no response was handed over; a refused one has its error.
   */
  client: z.literal(true).optional(),
  /**
   * The call is made to ask a question (`@appstrate/core/question`). The one its run ended on, whose
   * answer opens the next run, is named by a `question_asked` step; no other was asked.
   */
  question: z.literal(true).optional(),
});
const storedToolCallPartSchema = toolCallPartSchema.extend({
  signature: z.string().min(1).optional(),
});

const toolCallResponsePartSchema = z.strictObject({
  type: z.literal("tool_call_response"),
  /** The `id` of the `tool_call` it answers. */
  id: z.string().min(1),
  /** The tool's name, only on a response that opens a run: its call is in the run before. */
  name: z.string().min(1).optional(),
  response: z.unknown(),
  is_error: z.boolean(),
  duration_ms: z.number().int().nonnegative().optional(),
  acted_space_ids: z.array(z.string().min(1)).optional(),
  /** How a reader draws the call, as its response says it (the chat's MCP `_meta`). */
  presentation: toolPresentationSchema.optional(),
});

/** A file of the platform's store (`appfile://`) or a staged upload (`upload://`), by reference. */
const filePartSchema = z.strictObject({
  type: z.literal("file"),
  uri: z.string().refine(isAttachmentUri, "An 'appfile://' or 'upload://' URI"),
  mime_type: z.string().min(1),
  name: z.string().min(1).optional(),
  /** Bytes, when the file was stored before the entry. */
  size: z.number().int().nonnegative().optional(),
  /** The space the stored file lives in, which a reader opens it in. */
  spaceId: z.string().min(1).optional(),
});

/**
 * An agent the person launched from the composer: the launch instructions the platform resolved
 * (`prompts/get`) are what the model reads in place of the message's text, which they embed.
 */
const agentLaunchPartSchema = z.strictObject({
  type: z.literal("agent_launch"),
  name: z.string().min(1).max(64),
  title: z.string().min(1).max(200),
  instructions: z.string(),
});

/**
 * The person's reply to a question of an agent the conversation launched, given on its card: what the
 * platform read of the question, and the reply it checked against it.
 */
const agentAnswerPartSchema = z.strictObject({
  type: z.literal("agent_answer"),
  ...answeredAgentShape,
});
export type AgentAnswerPart = z.infer<typeof agentAnswerPartSchema>;

/** The integration whose connection resumed the conversation (a connect card's message). */
const integrationResumedPartSchema = z.strictObject({
  type: z.literal("integration_resumed"),
  packageId: z.string().min(1).optional(),
  name: z.string().max(200).optional(),
  icon: z.string().max(2048).optional(),
});

/**
 * What the platform tells the model before what the person wrote (their spaces, the date, notes):
 * stored so that every later turn sends the same bytes, never served, and never the person's words.
 */
const platformPartSchema = z.strictObject({
  type: z.literal("platform"),
  /** When the message was sent, as told to the model. */
  now: z.string(),
  /** The person's, as an IANA name, when their client gave one. */
  timeZone: z.string().optional(),
  /** What changed since the conversation last held it, by section name. */
  sections: z.array(z.strictObject({ key: z.string().min(1), text: z.string() })),
});
export type PlatformPart = z.infer<typeof platformPartSchema>;

const PLATFORM_TAG = "appstrate_context";

/** `text` between the tags the assistant's rules name; member-written text neither opens nor closes them. */
export function platformBlock(texts: readonly string[]): string {
  const inside = texts.join("\n\n").replace(/<(?=\/?appstrate_context\b)/gi, "&lt;");
  return `<${PLATFORM_TAG}>\n${inside}\n</${PLATFORM_TAG}>`;
}

/** What the model reads of a `platform` part. */
export function platformPartText({ now, timeZone, sections }: PlatformPart): string {
  return platformBlock([
    `Current date and time: ${now} (UTC).${timeZone ? ` The user's time zone is ${timeZone}.` : ""}`,
    ...sections.map((section) => section.text),
  ]);
}

/** The `platform` part an entry was stored with: a user message's, or a `reprompt` step's. */
export function platformPartOf(entry: TranscriptEntryBody): PlatformPart | undefined {
  if (entry.kind === "message") {
    return entry.role === "user"
      ? entry.parts.find((part): part is PlatformPart => part.type === "platform")
      : undefined;
  }
  return entry.type === "reprompt"
    ? platformPartSchema.safeParse(entry.data[REPROMPT_PLATFORM_KEY]).data
    : undefined;
}

/** The `data` key of a `reprompt` step holding what a user entry holds as a `platform` part. */
export const REPROMPT_PLATFORM_KEY = "platform";

const publicUserParts = [
  textPartSchema,
  filePartSchema,
  agentLaunchPartSchema,
  agentAnswerPartSchema,
  integrationResumedPartSchema,
] as const;

/** OpenTelemetry GenAI finish reasons, plus `cancelled` (stopped on request), which is ours. */
export const TRANSCRIPT_FINISH_REASONS = [
  "stop",
  "length",
  "content_filter",
  "tool_call",
  "compaction",
  "error",
  "cancelled",
] as const;
export type TranscriptFinishReason = (typeof TRANSCRIPT_FINISH_REASONS)[number];

/**
 * Step types. The list only grows: a new type is an addition, which a reader that does not know
 * it skips (the schemas are strict). `run_launched` is the platform's: a tool call of this transcript
 * launched a run ({@link runLaunchedStepDataSchema}). So is `question_asked`: the call the run ended
 * on asks a question ({@link questionAskedStepDataSchema}). `child_run_ended`: runs this run launched
 * ended, and the model was told (`message`, `runs`, `living`: how many descendants still run).
 * `child_run_alert`: one of them still runs, and the model was told that it is `silent` or close to
 * its own `deadline` (`message`, `reason`, `run`). Both carry `steered: true` when the message was
 * given by itself to a model at work; without it, consecutive ones were given in one message.
 */
export const TRANSCRIPT_STEP_TYPES = [
  "compaction",
  "warning",
  "error",
  "retry",
  "deadline",
  "reprompt",
  "output",
  "file_published",
  "log",
  "runtime_ready",
  "turn_end",
  "run_launched",
  "question_asked",
  "child_run_ended",
  "child_run_alert",
] as const;
export type TranscriptStepType = (typeof TRANSCRIPT_STEP_TYPES)[number];

export const TRANSCRIPT_STEP_LEVELS = ["debug", "info", "warn", "error"] as const;
export type TranscriptStepLevel = (typeof TRANSCRIPT_STEP_LEVELS)[number];

/**
 * The `data` of a `run_launched` step: the run a tool call launched, recorded by the platform in
 * the launcher's transcript (a conversation's or a run's) when the run is created, so a reader
 * knows the call's run before the call returns. It gives the call its run, and a reader draws a line
 * for it only when no call can carry the run once the transcript settled. Once the call's response
 * names the run, the response is what a reader reads.
 */
export const runLaunchedStepDataSchema = z.object({
  /** The `id` of the `tool_call` that launched the run. */
  tool_call_id: z.string().min(1),
  runId: z.string().min(1),
  /** The space the run runs in. */
  spaceId: z.string().min(1),
  /** The agent's package. */
  packageId: z.string().min(1),
});
export type RunLaunchedStepData = z.infer<typeof runLaunchedStepDataSchema>;

/**
 * The `data` of a `question_asked` step: the call that asks the question a run ended
 * `input_required` on, recorded by the platform in the transaction that ends the run. A run has one
 * at most, and a question call without one was never asked: refused, cut, or lost.
 */
export const questionAskedStepDataSchema = z.object({
  /** The entry that holds the call: a provider may give calls of several messages one id. */
  entry_id: z.string().min(1),
  tool_call_id: z.string().min(1),
});
export type QuestionAskedStepData = z.infer<typeof questionAskedStepDataSchema>;

const stepShape = {
  kind: z.literal("step"),
  type: z.enum(TRANSCRIPT_STEP_TYPES),
  level: z.enum(TRANSCRIPT_STEP_LEVELS),
  data: z.record(z.string(), z.unknown()),
};

/**
 * What a message holds for its provider alone: the effort its request asked for, in the
 * provider's own word. Some models are told it inside the conversation.
 */
const storedAssistantShape = { effort: z.string().min(1).optional() };

/**
 * The entry union, with a user's parts, an assistant's own parts and fields, and `extra` on every
 * member.
 */
function entrySchema<
  U extends z.ZodType,
  T extends z.ZodType,
  R extends z.ZodType,
  C extends z.ZodType,
  A extends z.ZodRawShape,
  X extends z.ZodRawShape,
>(userPart: U, assistant: { text: T; reasoning: R; toolCall: C; shape: A }, extra: X) {
  return z.discriminatedUnion("kind", [
    z.discriminatedUnion("role", [
      z
        .strictObject({
          ...extra,
          kind: z.literal("message"),
          role: z.literal("system"),
          parts: z.array(textPartSchema).min(1),
        })
        .describe(
          "A run's system instructions: what its model is given apart from the conversation (OpenTelemetry `gen_ai.system_instructions`), recorded once, before the message that launched it. A conversation's transcript never holds one: the chat's system prompt is the assistant's server-side configuration, not the conversation's history.",
        ),
      z.strictObject({
        ...extra,
        kind: z.literal("message"),
        role: z.literal("user"),
        parts: z.array(userPart).min(1),
      }),
      z.strictObject({
        ...extra,
        ...assistant.shape,
        kind: z.literal("message"),
        role: z.literal("assistant"),
        parts: z.array(z.union([assistant.text, assistant.reasoning, assistant.toolCall])),
        /**
         * The key its pieces streamed live under (the `message` of the `partial`, `delta` and
         * `settled` frames): the entry replaces that message in progress. Absent when nothing of
         * the message streamed (a run executed elsewhere, an entry a migration script converted,
         * a message stored with no delta).
         */
        message: z.string().min(1).optional(),
        finish_reason: z.enum(TRANSCRIPT_FINISH_REASONS).optional(),
        /**
         * The model that answered, by the provider's model id (OpenTelemetry `gen_ai.request.model`),
         * whatever id the loop addressed it by (a proxied chat turn addresses the platform's
         * model entry); a model alias by its own id, its backing staying private.
         */
        model: z.string().min(1).optional(),
        usage: tokenUsageSchema.optional(),
        /**
         * From the sending of this message's own request to the first piece the model streamed:
         * text, reasoning or a tool call, a block counting as soon as it opens. A failed request
         * and its retry are two messages, each with its own wait: the delay between them is in
         * neither. Absent when unobserved, or when nothing was streamed.
         */
        time_to_first_token_ms: z.number().int().nonnegative().optional(),
        /**
         * From the start of the response, as the loop sees it, to its end; absent when unobserved.
         * That start is the opening of the response, which may precede the first token (the two
         * durations then overlap), or the first token itself on a route that holds the opening
         * back, as a subscription's does.
         */
        latency_ms: z.number().int().nonnegative().optional(),
        /**
         * The window the request ran against, which the prompt in `usage` is a share of. Only the
         * loop knows it, its own fallback included.
         */
        context_window: z.number().int().positive().optional(),
        /** `context_window` is the loop's fallback: the model declared none. */
        context_window_assumed: z.literal(true).optional(),
      }),
      z.strictObject({
        ...extra,
        kind: z.literal("message"),
        role: z.literal("tool"),
        parts: z.array(toolCallResponsePartSchema).min(1),
      }),
    ]),
    z.strictObject({ ...extra, ...stepShape }),
  ]);
}

/**
 * An entry as a loop produces it and the platform stores it, provider state included. It carries
 * no id: its position is assigned when it is stored.
 */
export const transcriptEntryBodySchema = entrySchema(
  z.discriminatedUnion("type", [...publicUserParts, platformPartSchema]),
  {
    text: storedTextPartSchema,
    reasoning: storedReasoningPartSchema,
    toolCall: storedToolCallPartSchema,
    shape: storedAssistantShape,
  },
  {},
);
export type TranscriptEntryBody = z.infer<typeof transcriptEntryBodySchema>;

/**
 * A stored entry as the store reads it: its body, its position (`id`), which orders, pages and
 * resumes, and the turn it belongs to (`turn_id`, the `transcript_entries.turn_id` column).
 */
export type TranscriptEntry = TranscriptEntryBody & { id: string; turn_id: string };

/** A served entry: its position, its turn and its body without what only a model or a provider reads. */
export const publicTranscriptEntrySchema = entrySchema(
  z.discriminatedUnion("type", publicUserParts),
  {
    text: textPartSchema,
    reasoning: publicReasoningPartSchema,
    toolCall: toolCallPartSchema,
    shape: {},
  },
  {
    id: z.string().min(1),
    /** The turn the entry belongs to: the run id for a run's entries, the turn's id in a conversation. */
    turn_id: z.string().min(1),
  },
);
export type PublicTranscriptEntry = z.infer<typeof publicTranscriptEntrySchema>;

/** `entry` as the API serves it: without its provider's state, nor what the platform told the model. */
export function toPublicTranscriptEntry(entry: TranscriptEntry): PublicTranscriptEntry {
  // Every other key is copied, `id` and `turn_id` included.
  return withoutPlatformWords(withoutProviderState(entry)) as PublicTranscriptEntry;
}

/** A question put to the person: the call that asks it, with the entry that holds it, and what it asks. */
export interface Question {
  entryId: string;
  callId: string;
  questions: AskedQuestion[];
}

type ReadEntry = TranscriptEntry | PublicTranscriptEntry;

/** The question the call `asked` names puts; `undefined` when `entries` do not hold that call. */
export function questionAt(
  entries: readonly ReadEntry[],
  asked: QuestionAskedStepData,
): Question | undefined {
  const entry = entries.find(({ id }) => id === asked.entry_id);
  if (entry?.kind !== "message" || entry.role !== "assistant") return undefined;
  for (const part of entry.parts) {
    if (part.type === "tool_call" && part.question && part.id === asked.tool_call_id) {
      const questions = askedQuestions(part.arguments);
      return { entryId: entry.id, callId: part.id, questions };
    }
  }
  return undefined;
}

/** The question the run `entries` are of ended on, which its `question_asked` step names. */
export function questionAsked(entries: readonly ReadEntry[]): Question | undefined {
  for (const entry of entries) {
    if (entry.kind !== "step" || entry.type !== "question_asked") continue;
    const asked = questionAskedStepDataSchema.safeParse(entry.data).data;
    return asked && questionAt(entries, asked);
  }
  return undefined;
}

/** `entry` without what the platform told the model in it. */
function withoutPlatformWords(entry: TranscriptEntryBody): TranscriptEntryBody {
  if (entry.kind === "message" && entry.role === "user") {
    return { ...entry, parts: entry.parts.filter((part) => part.type !== "platform") };
  }
  if (entry.kind === "step" && entry.type === "reprompt" && REPROMPT_PLATFORM_KEY in entry.data) {
    const { [REPROMPT_PLATFORM_KEY]: _platform, ...data } = entry.data;
    return { ...entry, data };
  }
  return entry;
}

/** `entry` without what only its provider reads: what may leave the process that produced it. */
export function withoutProviderState(entry: TranscriptEntryBody): TranscriptEntryBody {
  if (entry.kind !== "message" || entry.role !== "assistant") return entry;
  const { effort: _effort, ...message } = entry;
  return {
    ...message,
    parts: entry.parts.flatMap((part) => {
      // An empty text was there for its signature alone.
      if (part.type === "text" && !part.content) return [];
      const { signature: _signature, ...rest } = part;
      return [rest];
    }),
  };
}

export interface FittedTranscriptEntry {
  entry: TranscriptEntryBody;
  /** The entry's size before it was bounded. */
  bytes: number;
  storedBytes: number;
  /** The part budget the entry was bounded at; absent for an entry kept whole. */
  partBudgetBytes?: number;
}

function entryBytes(entry: TranscriptEntryBody): number {
  return Buffer.byteLength(JSON.stringify(entry), "utf8");
}

/**
 * `entry` within {@link TRANSCRIPT_ENTRY_BYTE_LIMIT}, the size rule of a run's stored entry, for the
 * loop that produces it and the store that receives it: whole when it fits, since a later turn
 * hands it back to the model as it was; else its parts bounded, at halving budgets, until it does.
 * Never dropped: an entry no budget fits (thousands of parts) is kept at the smallest.
 */
export function fitTranscriptEntry(entry: TranscriptEntryBody): FittedTranscriptEntry {
  const bytes = entryBytes(entry);
  let fitted: FittedTranscriptEntry = { entry, bytes, storedBytes: bytes };
  if (bytes <= TRANSCRIPT_ENTRY_BYTE_LIMIT) return fitted;
  for (const partBudgetBytes of PART_BUDGETS) {
    const bounded = boundTranscriptEntry(entry, partBudgetBytes);
    fitted = { entry: bounded, bytes, storedBytes: entryBytes(bounded), partBudgetBytes };
    if (fitted.storedBytes <= TRANSCRIPT_ENTRY_BYTE_LIMIT) break;
  }
  return fitted;
}

/**
 * {@link fitTranscriptEntry} for an entry of a conversation with the assistant, whose `user` entry
 * is the only record of what the person wrote: its `text` parts are never cut, and the others are
 * fitted as if they were not there. Such an entry may exceed the limit.
 */
export function fitConversationEntry(entry: TranscriptEntryBody): FittedTranscriptEntry {
  if (entry.kind !== "message" || entry.role !== "user") return fitTranscriptEntry(entry);
  const others = entry.parts.filter((part) => part.type !== "text");
  const { partBudgetBytes } = fitTranscriptEntry({ ...entry, parts: others });
  const bytes = entryBytes(entry);
  if (partBudgetBytes === undefined) return { entry, bytes, storedBytes: bytes };
  const fitted: TranscriptEntryBody = {
    ...entry,
    parts: entry.parts.map((part) =>
      part.type === "text" ? part : boundUserPart(part, partBudgetBytes),
    ),
  };
  return { entry: fitted, bytes, storedBytes: entryBytes(fitted), partBudgetBytes };
}

/** Whether `content`, of a text or a reasoning part, is what {@link fitTranscriptEntry} left of it. */
export function isCutPart(content: string): boolean {
  return PART_BUDGETS.some((bytes) => isCutText(content, bytes));
}

type UserPart = Extract<TranscriptEntryBody, { role: "user" }>["parts"][number];

function boundUserPart(part: UserPart, partBudgetBytes: number): UserPart {
  if (part.type === "text") {
    const content = boundText(part.content, partBudgetBytes * USER_TEXT_BUDGET_FACTOR);
    return { ...part, content };
  }
  if (part.type === "agent_launch") {
    return { ...part, instructions: boundText(part.instructions, partBudgetBytes) };
  }
  if (part.type === "platform") {
    return {
      ...part,
      sections: part.sections.map((section) => ({
        ...section,
        text: boundText(section.text, partBudgetBytes),
      })),
    };
  }
  return part;
}

/**
 * `entry` with each part within `partBudgetBytes`, by the rule of `@appstrate/core/bounded-content`:
 * text and reasoning content, tool arguments, tool responses and each value of a step's `data`.
 * Its structure is kept: same entry, same parts, same keys. An assistant's part whose
 * content is cut loses its `signature`, which only names the whole text. Two exceptions: a `user`
 * entry's `text` parts, what a person wrote, get {@link USER_TEXT_BUDGET_FACTOR} times the budget;
 * a tool call's arguments and response get `toolBudgetBytes`.
 */
export function boundTranscriptEntry(
  entry: TranscriptEntryBody,
  partBudgetBytes: number,
  toolBudgetBytes = partBudgetBytes,
): TranscriptEntryBody {
  if (entry.kind === "step") {
    return {
      ...entry,
      data: Object.fromEntries(
        Object.entries(entry.data).map(([key, value]) => [
          key,
          boundContent(value, partBudgetBytes),
        ]),
      ),
    };
  }
  switch (entry.role) {
    case "system":
      return {
        ...entry,
        parts: entry.parts.map((part) => ({
          ...part,
          content: boundText(part.content, partBudgetBytes),
        })),
      };
    case "user":
      return { ...entry, parts: entry.parts.map((part) => boundUserPart(part, partBudgetBytes)) };
    case "assistant":
      return {
        ...entry,
        parts: entry.parts.map((part) => {
          switch (part.type) {
            case "text":
            case "reasoning": {
              const content = boundText(part.content, partBudgetBytes);
              if (content === part.content) return part;
              const { signature: _signature, ...rest } = part;
              return { ...rest, content };
            }
            case "tool_call": {
              const args = boundContent(part.arguments, toolBudgetBytes);
              if (args === part.arguments) return part;
              const { signature: _signature, ...rest } = part;
              return { ...rest, arguments: args };
            }
          }
        }),
      };
    case "tool":
      return {
        ...entry,
        parts: entry.parts.map((part) => ({
          ...part,
          response: boundContent(part.response, toolBudgetBytes),
        })),
      };
  }
}

/**
 * The live transcript stream (`GET /api/realtime/transcript`) of one owner, a run or a
 * conversation. A subscriber resuming after the entry it last holds receives, in order, the stored
 * entries after it, then the message in progress (`partial`), then `delta`s and new `entry`s as
 * they come, `settled` for a message that ends. A message begun while the one before it was being
 * stored opens on a `partial` too, sent once that one is settled. Only an `entry` frame carries an
 * SSE `id` (its position), so a reconnection's `Last-Event-ID` is always the last entry received.
 *
 * A message in progress is named by `message`, a key its producer draws when the message starts,
 * and its pieces are numbered by `seq` from 1. A `partial` holds every piece up to its `seq`; a
 * reader applies a `delta` of the same `message` only past the `seq` it holds, so a snapshot and
 * deltas never double. The stored assistant `entry` of a streamed message carries that `message`
 * key: sending the entry retires the message in progress, and the reader drops its pieces.
 * `settled` says the message is over either way: stored (its `entry` was sent before the frame) or
 * abandoned (it will have no entry: its write failed, or the turn ended with it in progress); it
 * matters for a message that gets no entry. Deltas are never stored, and a runner that sends
 * settled entries only (a CLI run) produces none.
 *
 * A run's transcript ends: once the run is terminal, the stream sends its last entries, then `end`
 * (no data), then closes, and a reader does not reconnect. A conversation's stream has no end; it
 * closes after `path_changed` (no data) once the conversation went back to an earlier message or
 * shows another version of one: what the reader holds is no longer the transcript, which it reads
 * again from its start.
 */

const liveMessageShape = {
  /** The turn the message belongs to: the run id for a run, the minted turn id for a chat turn. */
  turn_id: z.string().min(1),
  /** The message's key, drawn by its producer when it starts streaming. */
  message: z.string().min(1),
};

/** One block of a message in progress, at its `index` in the message as the model streams it. */
export const transcriptPartialPartSchema = z.strictObject({
  index: z.number().int().nonnegative(),
  type: z.enum(["text", "reasoning", "tool_call"]),
  /** The text or reasoning so far, or a tool call's arguments as the raw JSON streamed so far. */
  content: z.string(),
  /** A tool call's id and name, once streamed. */
  id: z.string().min(1).optional(),
  name: z.string().min(1).optional(),
});
export type TranscriptPartialPart = z.infer<typeof transcriptPartialPartSchema>;

/** A snapshot of the message in progress: every piece up to `seq`. */
export const transcriptPartialSchema = z.strictObject({
  ...liveMessageShape,
  seq: z.number().int().nonnegative(),
  parts: z.array(transcriptPartialPartSchema),
});
export type TranscriptPartial = z.infer<typeof transcriptPartialSchema>;

/** One piece of the message in progress. */
export const transcriptDeltaSchema = z.strictObject({
  ...liveMessageShape,
  seq: z.number().int().positive(),
  type: z.enum(["text", "reasoning", "tool_call"]),
  index: z.number().int().nonnegative(),
  delta: z.string(),
  id: z.string().min(1).optional(),
  name: z.string().min(1).optional(),
});
export type TranscriptDelta = z.infer<typeof transcriptDeltaSchema>;

/**
 * The message `message` is over: stored (its `entry`, which carries the key, was sent before this
 * frame) or abandoned (it will have no entry).
 */
export const transcriptSettledSchema = z.strictObject(liveMessageShape);
export type TranscriptSettled = z.infer<typeof transcriptSettledSchema>;

/** What the loop hosting a turn publishes for its subscribers, whichever process they are on. */
export const transcriptLiveFrameSchema = z.discriminatedUnion("event", [
  z.strictObject({ event: z.literal("partial"), data: transcriptPartialSchema }),
  z.strictObject({ event: z.literal("delta"), data: transcriptDeltaSchema }),
  z.strictObject({ event: z.literal("settled"), data: transcriptSettledSchema }),
]);
export type TranscriptLiveFrame = z.infer<typeof transcriptLiveFrameSchema>;

/** The `data` schema of each named frame of the transcript stream that carries any. */
export const TRANSCRIPT_STREAM_EVENT_SCHEMAS = {
  entry: publicTranscriptEntrySchema,
  partial: transcriptPartialSchema,
  delta: transcriptDeltaSchema,
  settled: transcriptSettledSchema,
} as const;

/**
 * Every frame of the transcript stream; `ping` is the keep-alive, `end` the last frame of a run's
 * transcript and `path_changed` that of a conversation's, all with empty data.
 */
export type TranscriptStreamFrame =
  | { event: "entry"; data: PublicTranscriptEntry }
  | TranscriptLiveFrame
  | { event: "ping"; data: "" }
  | { event: "end"; data: "" }
  | { event: "path_changed"; data: "" };

/**
 * `partial` with `delta` applied: the snapshot a late subscriber receives. A delta at or below the
 * snapshot's `seq` is already in it and changes nothing.
 */
export function applyTranscriptDelta(
  partial: TranscriptPartial,
  delta: TranscriptDelta,
): TranscriptPartial {
  if (delta.seq <= partial.seq) return partial;
  const parts = [...partial.parts];
  const at = parts.findIndex((part) => part.index === delta.index);
  const current = at === -1 ? undefined : parts[at]!;
  const next: TranscriptPartialPart = {
    index: delta.index,
    type: delta.type,
    content: (current?.content ?? "") + delta.delta,
    ...((delta.id ?? current?.id) ? { id: delta.id ?? current?.id } : {}),
    ...((delta.name ?? current?.name) ? { name: delta.name ?? current?.name } : {}),
  };
  if (at === -1) parts.push(next);
  else parts[at] = next;
  parts.sort((a, b) => a.index - b.index);
  return { ...partial, seq: delta.seq, parts };
}
