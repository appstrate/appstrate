// SPDX-License-Identifier: Apache-2.0

import { z } from "zod";
import { isAttachmentUri } from "./file-uri.ts";
import { withByteCap } from "./safe-json.ts";
import { appstrateResumeSchema } from "./chat-turn-metadata.ts";
import { agentQuestionReplySchema } from "./question.ts";

export const AGENT_PROMPT_PART_TYPE = "data-agent-prompt";

/** The person's reply to the question of an agent, given on its card (`AgentQuestionReply`). */
export const AGENT_ANSWER_PART_TYPE = "data-agent-answer";

/** What the browser sends on its new message: never a `text`, which the turn alone resolves. */
const clientAgentPromptDataSchema = z.strictObject({
  name: z.string().min(1).max(64),
  title: z.string().min(1).max(200),
});

/** The stored shape, which a replayed history carries back: the turn replaces its `text`. */
export const agentPromptDataSchema = clientAgentPromptDataSchema.extend({
  text: z.string().optional(),
});

/** Ceiling on the turn's last (persisted) message; attachments ride as references. */
export const CHAT_MESSAGE_MAX_BYTES = 256 * 1024;

/** The `metadata.appstrate` a user message may carry. */
const userAppstrateMetadataSchema = z.strictObject({ resume: appstrateResumeSchema });

const messageShape = z.looseObject({
  id: z.string().optional(),
  role: z.enum(["user", "assistant"]),
  parts: z.array(z.looseObject({ type: z.string() })),
});

function validateMessage(
  message: z.infer<typeof messageShape>,
  issue: (path: (string | number)[], reason: string) => void,
) {
  if (message.id === undefined) issue(["id"], "The new message requires an id.");
  const metadata = (message as { metadata?: { appstrate?: unknown } | null }).metadata;
  if (
    message.role === "user" &&
    metadata?.appstrate !== undefined &&
    !userAppstrateMetadataSchema.safeParse(metadata.appstrate).success
  )
    issue(["metadata", "appstrate"], "Invalid appstrate metadata on a user message.");
  let launches = 0;
  let replies = 0;
  for (const [index, part] of message.parts.entries()) {
    if (part.type === "text" && typeof part.text !== "string")
      issue(["parts", index, "text"], "A text part requires text.");
    if (part.type === AGENT_PROMPT_PART_TYPE) {
      if (++launches > 1 || !clientAgentPromptDataSchema.safeParse(part.data).success)
        issue(
          ["parts", index, "data"],
          "A user message carries at most one agent launch: { name, title }.",
        );
    }
    if (part.type === AGENT_ANSWER_PART_TYPE) {
      if (++replies > 1 || !agentQuestionReplySchema.safeParse(part.data).success)
        issue(
          ["parts", index, "data"],
          "A user message carries at most one reply to an agent: { runId } with answers or skipped.",
        );
    }
    if (part.type === "file") {
      if (typeof part.mediaType !== "string")
        issue(["parts", index, "mediaType"], "A file part requires mediaType.");
      if (!isAttachmentUri(part.url))
        issue(
          ["parts", index, "url"],
          "File attachment URI must be an 'upload://' or 'appfile://' URI.",
        );
    }
  }
}

/**
 * The message a person sends to a conversation: one new user message, the turn's input. The
 * conversation before it is the server's transcript, never resent.
 */
export const submittedChatMessageSchema = messageShape.superRefine((message, ctx) => {
  const issue = (path: (string | number)[], reason: string) =>
    ctx.addIssue({ code: "custom", path, message: reason });
  if (message.role !== "user") issue(["role"], "The message sent is a user message.");
  validateMessage(message, issue);
  withByteCap(CHAT_MESSAGE_MAX_BYTES)(message, ctx);
});

export type SubmittedChatMessage = z.infer<typeof submittedChatMessageSchema>;
