// SPDX-License-Identifier: Apache-2.0

/** The `user` entry a submitted message becomes (`@appstrate/core/transcript`). */

import {
  AGENT_ANSWER_PART_TYPE,
  AGENT_PROMPT_PART_TYPE,
  type SubmittedChatMessage,
} from "@appstrate/core/chat-message";
import { appstrateResumeSchema } from "@appstrate/core/chat-turn-metadata";
import type { AgentAnswerPart, TranscriptEntryBody } from "@appstrate/core/transcript";
import type { AgentLaunch } from "./agent-launch.ts";
import {
  isSubmittedFilePart,
  resolveFilePart,
  type ResolvedChatAttachment,
  type UploadResolution,
} from "@appstrate/shared-types/chat/attachments";

export type UserEntryBody = Extract<TranscriptEntryBody, { kind: "message"; role: "user" }>;
type UserPart = UserEntryBody["parts"][number];

/** The integration a message resumes after (`metadata.appstrate.resume`), when it names one. */
function resumedPart(message: SubmittedChatMessage): UserPart | undefined {
  const metadata = (message as { metadata?: { appstrate?: { resume?: unknown } } | null }).metadata;
  const parsed = appstrateResumeSchema.safeParse(metadata?.appstrate?.resume);
  if (!parsed.success) return undefined;
  const { packageId, name, icon } = parsed.data;
  return {
    type: "integration_resumed",
    ...(packageId ? { packageId } : {}),
    ...(name ? { name } : {}),
    ...(icon ? { icon } : {}),
  };
}

/**
 * The user entry of a submitted message, its parts in the order sent: typed text, each file by
 * its resolved `appfile://`, the agent launch with its resolved instructions, the reply to an agent
 * as it was checked. Returns what each `upload://` became, for the composer.
 */
export async function userEntryOf(
  message: SubmittedChatMessage,
  {
    launch,
    agentAnswer,
  }: { launch?: AgentLaunch | null; agentAnswer?: AgentAnswerPart | undefined },
  resolve: (uri: string) => Promise<ResolvedChatAttachment>,
): Promise<{ entry: UserEntryBody; uploads: UploadResolution[] }> {
  const parts: UserPart[] = [];
  const uploads: UploadResolution[] = [];
  const resumed = resumedPart(message);
  if (resumed) parts.push(resumed);
  for (const part of message.parts) {
    if (part.type === "text" && typeof part.text === "string" && part.text.length > 0) {
      parts.push({ type: "text", content: part.text });
    } else if (isSubmittedFilePart(part)) {
      const { resolved, upload } = await resolveFilePart(part, resolve);
      if (upload) uploads.push(upload);
      parts.push({
        type: "file",
        uri: resolved.uri,
        mime_type: resolved.mime,
        ...(resolved.name ? { name: resolved.name } : {}),
        size: resolved.size,
        spaceId: resolved.spaceId,
      });
    } else if (part.type === AGENT_PROMPT_PART_TYPE && launch) {
      parts.push({ type: "agent_launch", ...launch });
    } else if (part.type === AGENT_ANSWER_PART_TYPE && agentAnswer) {
      parts.push(agentAnswer);
    }
  }
  return { entry: { kind: "message", role: "user", parts }, uploads };
}
