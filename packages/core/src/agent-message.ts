// SPDX-License-Identifier: Apache-2.0

/**
 * What someone says to an agent for one run: a text, files, or both. The manifest declares whether
 * the agent takes a message, a launch brings one, and the run records it.
 */

import { z } from "zod";
import { isAttachmentUri } from "./file-uri.ts";
import { asRecord } from "./safe-json.ts";
import { AGENT_INTERACTION_META_KEY } from "./validation.ts";

const declarationSchema = z.object({
  /** A new request without a message is refused. */
  required: z.boolean().default(false),
  /** Files come with the message, or are the message. */
  attachments: z.boolean().default(false),
});

/** An agent that takes a message, as its manifest declares it. */
export type AgentMessageDeclaration = z.infer<typeof declarationSchema>;

/** Every member of the extension that this version reads. */
const interactionSchema = z.strictObject({
  message: declarationSchema.strict().optional(),
  /** Its value is judged by `findUndeclaredMessageField`. */
  message_field: z.unknown().optional(),
});

const interactionOf = (manifest: unknown): unknown =>
  asRecord(asRecord(manifest)._meta)[AGENT_INTERACTION_META_KEY];

/** `null`: the agent takes no message. A declaration no write path accepts reads as none. */
export function readAgentMessage(manifest: unknown): AgentMessageDeclaration | null {
  return declarationSchema.safeParse(asRecord(interactionOf(manifest)).message).data ?? null;
}

const interactionIssues = (manifest: unknown) =>
  interactionSchema.optional().safeParse(interactionOf(manifest)).error?.issues ?? [];

const interactionPath = (path: PropertyKey[]) => [
  "_meta",
  AGENT_INTERACTION_META_KEY,
  ...path.map(String),
];

/** What every refusal ends on: the form to write. */
const FORM =
  'An agent that takes a message declares `{ "message": { "required": true, "attachments": true } }`, both optional.';

/** The members this version reads that hold a value they cannot have, which no write path takes. */
export function findInvalidInteractionMeta(
  manifest: unknown,
): { path: string[]; message: string }[] {
  return interactionIssues(manifest)
    .filter((issue) => issue.code !== "unrecognized_keys")
    .map((issue) => ({
      path: interactionPath(issue.path),
      message: `${issue.message}. ${FORM}`,
    }));
}

/** A member of the extension, or of its `message`, that this version does not read. */
export interface UnknownInteractionMember {
  path: string[];
  value: unknown;
  /** Its refusal, for a write that brings it. */
  message: string;
}

/**
 * AFPS §10 has a reader keep the extension data it does not understand: such a member is kept,
 * without effect, wherever it already is. Only a write that brings one is refused.
 */
export function findUnknownInteractionMembers(manifest: unknown): UnknownInteractionMember[] {
  return interactionIssues(manifest).flatMap((issue) => {
    if (issue.code !== "unrecognized_keys") return [];
    const nested = issue.path.length > 0;
    const owner = nested ? "message" : AGENT_INTERACTION_META_KEY;
    const known = Object.keys((nested ? declarationSchema : interactionSchema).shape);
    const interaction = asRecord(interactionOf(manifest));
    const holder = nested ? asRecord(interaction.message) : interaction;
    return issue.keys.map((key) => ({
      path: interactionPath([...issue.path, key]),
      value: holder[key],
      message: `\`${key}\` is unknown here: \`${owner}\` takes ${known.map((name) => `\`${name}\``).join(", ")}. ${FORM}`,
    }));
  });
}

/** The message a launch brings, as every door receives it. */
export const launchMessageSchema = z.strictObject({
  text: z.string().optional(),
  files: z
    .array(
      z
        .string()
        .refine(
          isAttachmentUri,
          "A message takes a file by its address in Appstrate, never by its content (`data:`) or another URL: " +
            "upload the file first and send its `upload://` address, or send the `appfile://` address of a stored file.",
        ),
    )
    .optional(),
});
export type LaunchMessage = z.infer<typeof launchMessageSchema>;

/** One line of the conversation an application says came before the message. */
export interface ReportedMessage {
  role: "user" | "assistant";
  content: string;
}

/** A file of a recorded message, under the names of the transcript's `file` part. */
export interface RecordedMessageFile {
  uri: string;
  name: string;
  mime_type: string;
  /** Bytes. */
  size: number;
}

/** The message of a run, as it is recorded and as every read serves it. */
export interface RecordedMessage {
  text: string;
  files: RecordedMessageFile[];
}

/** UTF-8 bytes a message's text and the history reported with it hold together. */
export const AGENT_MESSAGE_MAX_BYTES = 256 * 1024;

/** Nothing written and no file: a blank message is no message. */
export function isBlankMessage(message: { text?: string; files?: readonly unknown[] }): boolean {
  return !message.text?.trim() && !message.files?.length;
}

export type AgentMessageRefusal =
  "agent_takes_no_message" | "agent_takes_no_attachment" | "message_required" | "message_too_large";

/** Why an agent cannot be given this message; `null` when it can. The parameters are judged apart. */
export function judgeMessage({
  declaration,
  message,
  history = [],
  newRequest,
}: {
  declaration: AgentMessageDeclaration | null;
  message?: LaunchMessage;
  history?: readonly ReportedMessage[];
  /** False for what goes on with a request (an answer, tool results), which needs no message. */
  newRequest: boolean;
}): AgentMessageRefusal | null {
  const said = message && !isBlankMessage(message) ? message : undefined;
  if (!declaration) return said || history.length > 0 ? "agent_takes_no_message" : null;
  if (!declaration.attachments && said?.files?.length) return "agent_takes_no_attachment";
  if (declaration.required && newRequest && !said) return "message_required";
  const texts = [said?.text ?? "", ...history.map(({ content }) => content)];
  const bytes = texts.reduce((sum, text) => sum + new TextEncoder().encode(text).byteLength, 0);
  return bytes > AGENT_MESSAGE_MAX_BYTES ? "message_too_large" : null;
}
