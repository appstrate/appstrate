// SPDX-License-Identifier: Apache-2.0

import { z } from "zod";
import { isAttachmentUri } from "./file-uri.ts";
import { withByteCap } from "./safe-json.ts";
import { appstrateResumeSchema } from "./chat-turn-metadata.ts";

export const AGENT_PROMPT_PART_TYPE = "data-agent-prompt";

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
  submitted: boolean,
  issue: (path: (string | number)[], reason: string) => void,
) {
  if (submitted && message.id === undefined) issue(["id"], "The new message requires an id.");
  const metadata = (message as { metadata?: { appstrate?: unknown } | null }).metadata;
  if (
    message.role === "user" &&
    metadata?.appstrate !== undefined &&
    !userAppstrateMetadataSchema.safeParse(metadata.appstrate).success
  )
    issue(["metadata", "appstrate"], "Invalid appstrate metadata on a user message.");
  let launches = 0;
  for (const [index, part] of message.parts.entries()) {
    if (part.type === "text" && typeof part.text !== "string")
      issue(["parts", index, "text"], "A text part requires text.");
    if (part.type === AGENT_PROMPT_PART_TYPE) {
      const data = submitted ? clientAgentPromptDataSchema : agentPromptDataSchema;
      if (message.role !== "user" || ++launches > 1 || !data.safeParse(part.data).success)
        issue(
          ["parts", index, "data"],
          "A user message carries at most one agent launch: { name, title } on the new message (and the text a stored one holds).",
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

/** A persisted message as the browser can replay it, including extension parts and optional old ids. */
export const historicalChatMessageSchema = messageShape.superRefine((message, ctx) =>
  validateMessage(message, false, (path, reason) =>
    ctx.addIssue({ code: "custom", path, message: reason }),
  ),
);

/**
 * The message a person sends to a conversation: one new user message, the turn's input. The
 * conversation before it is the server's transcript, never resent.
 */
export const submittedChatMessageSchema = messageShape.superRefine((message, ctx) => {
  const issue = (path: (string | number)[], reason: string) =>
    ctx.addIssue({ code: "custom", path, message: reason });
  if (message.role !== "user") issue(["role"], "The message sent is a user message.");
  validateMessage(message, true, issue);
  withByteCap(CHAT_MESSAGE_MAX_BYTES)(message, ctx);
});
