// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * One transcript for chat turns and agent runs: the entries a loop records, the shape a runner
 * sends, the row body the platform stores and what the API serves.
 *
 * Roles, part types and finish reasons take the OpenTelemetry GenAI names (`tool_call`,
 * `tool_call_response`, `finish_reason`); what those conventions do not cover is a `step` entry
 * with a type of ours. The shape is versioned by {@link TRANSCRIPT_VERSION}, not by theirs.
 *
 * Turns. A turn is one input from outside (a person's message; a run's launch by a person, a
 * schedule or an API caller) and everything the agent does until it settles: a chat turn's id is
 * its assistant message id, and a run has exactly one turn, whose id is the run id. A prompt the
 * platform injects into a loop (a run's output re-prompt or deadline nudge, the chat's final
 * step) opens no turn: it is a `reprompt` step of the turn it serves, never a `user` message.
 *
 * Reasoning signatures. A reasoning part's `signature` (the provider's opaque proof, or the
 * encrypted payload of a fully redacted block) is stored so the loop can hand it back to the
 * model, and never leaves the server: the API serves {@link publicTranscriptEntrySchema}, which
 * {@link toPublicTranscriptEntry} produces.
 */

import { z } from "zod";
import { boundContent, boundText } from "./bounded-content.ts";
import { isAttachmentUri } from "./file-uri.ts";
import { toolPresentationSchema } from "./mcp-presentation.ts";
import { tokenUsageSchema } from "./token-usage.ts";

/** Version of the stored entry shape; a change that breaks a reader raises it. */
export const TRANSCRIPT_VERSION = 1;

/** Byte budget of one part of an entry as its producer bounds it (`boundTranscriptEntry`). */
export const TRANSCRIPT_PART_BYTE_LIMIT = 64 * 1024;

/** Byte budget of one stored entry: the store's backstop, past which it bounds again, never drops. */
export const TRANSCRIPT_ENTRY_BYTE_LIMIT = 512 * 1024;

const textPartSchema = z.strictObject({ type: z.literal("text"), content: z.string() });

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
  presentation: toolPresentationSchema.optional(),
});

const toolCallResponsePartSchema = z.strictObject({
  type: z.literal("tool_call_response"),
  /** The `id` of the `tool_call` it answers. */
  id: z.string().min(1),
  response: z.unknown(),
  is_error: z.boolean(),
  duration_ms: z.number().int().nonnegative().optional(),
  acted_space_ids: z.array(z.string().min(1)).optional(),
  /** The run this response names (a launch, a wait), which a reader nests. */
  run_id: z.string().min(1).optional(),
});

/** A file of the platform's store (`appfile://`) or a staged upload (`upload://`), by reference. */
const filePartSchema = z.strictObject({
  type: z.literal("file"),
  uri: z.string().refine(isAttachmentUri, "An 'appfile://' or 'upload://' URI"),
  mime_type: z.string().min(1),
  name: z.string().min(1).optional(),
});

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
 * Step types. The list only grows: a new type is an addition, and a reader shows a type it does
 * not know as a generic step.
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
] as const;
export type TranscriptStepType = (typeof TRANSCRIPT_STEP_TYPES)[number];

export const TRANSCRIPT_STEP_LEVELS = ["debug", "info", "warn", "error"] as const;
export type TranscriptStepLevel = (typeof TRANSCRIPT_STEP_LEVELS)[number];

const stepShape = {
  kind: z.literal("step"),
  type: z.enum(TRANSCRIPT_STEP_TYPES),
  level: z.enum(TRANSCRIPT_STEP_LEVELS),
  data: z.record(z.string(), z.unknown()),
};

/** The entry union, with `reasoningPart` for reasoning and `extra` on every member. */
function entrySchema<R extends z.ZodType, X extends z.ZodRawShape>(reasoningPart: R, extra: X) {
  return z.discriminatedUnion("kind", [
    z.discriminatedUnion("role", [
      z.strictObject({
        ...extra,
        kind: z.literal("message"),
        role: z.literal("user"),
        parts: z.array(z.discriminatedUnion("type", [textPartSchema, filePartSchema])).min(1),
      }),
      z.strictObject({
        ...extra,
        kind: z.literal("message"),
        role: z.literal("assistant"),
        parts: z.array(z.union([textPartSchema, reasoningPart, toolCallPartSchema])),
        finish_reason: z.enum(TRANSCRIPT_FINISH_REASONS).optional(),
        model: z.string().min(1).optional(),
        usage: tokenUsageSchema.optional(),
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
 * An entry as a loop produces it and the platform stores it, reasoning signatures included. It
 * carries no id: its position is assigned when it is stored.
 */
export const transcriptEntryBodySchema = entrySchema(storedReasoningPartSchema, {});
export type TranscriptEntryBody = z.infer<typeof transcriptEntryBodySchema>;

/** A stored entry: its body and its position (`id`), which orders, pages and resumes. */
export type TranscriptEntry = TranscriptEntryBody & { id: string };

/** A served entry: its position and its body without any reasoning `signature`. */
export const publicTranscriptEntrySchema = entrySchema(publicReasoningPartSchema, {
  id: z.string().min(1),
});
export type PublicTranscriptEntry = z.infer<typeof publicTranscriptEntrySchema>;

export type TranscriptPart = Extract<TranscriptEntryBody, { kind: "message" }>["parts"][number];

/** `entry` without its position: the body a loop produces and a row stores. */
export function transcriptEntryBody(entry: TranscriptEntry): TranscriptEntryBody {
  const { id: _id, ...body } = entry;
  return body as TranscriptEntryBody;
}

/** `entry` as the API serves it: every reasoning `signature` removed. */
export function toPublicTranscriptEntry(entry: TranscriptEntry): PublicTranscriptEntry {
  if (entry.kind !== "message" || entry.role !== "assistant") return entry;
  return {
    ...entry,
    parts: entry.parts.map((part) => {
      if (part.type !== "reasoning") return part;
      const { signature: _signature, ...rest } = part;
      return rest;
    }),
  };
}

/**
 * `entry` with each part within `partBudgetBytes`, by the rule of `@appstrate/core/bounded-content`:
 * text and reasoning content, tool arguments, tool responses and each value of a step's `data`.
 * Its structure is kept: same entry, same parts, same keys. A reasoning part whose content is cut
 * loses its `signature`, which only proves the whole text.
 */
export function boundTranscriptEntry(
  entry: TranscriptEntryBody,
  partBudgetBytes: number,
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
    case "user":
      return {
        ...entry,
        parts: entry.parts.map((part) =>
          part.type === "text"
            ? { ...part, content: boundText(part.content, partBudgetBytes) }
            : part,
        ),
      };
    case "assistant":
      return {
        ...entry,
        parts: entry.parts.map((part) => {
          switch (part.type) {
            case "text":
              return { ...part, content: boundText(part.content, partBudgetBytes) };
            case "reasoning": {
              const content = boundText(part.content, partBudgetBytes);
              if (content === part.content) return part;
              const { signature: _signature, ...rest } = part;
              return { ...rest, content };
            }
            case "tool_call":
              return { ...part, arguments: boundContent(part.arguments, partBudgetBytes) };
          }
        }),
      };
    case "tool":
      return {
        ...entry,
        parts: entry.parts.map((part) => ({
          ...part,
          response: boundContent(part.response, partBudgetBytes),
        })),
      };
  }
}
