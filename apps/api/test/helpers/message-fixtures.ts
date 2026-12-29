// SPDX-License-Identifier: Apache-2.0

/** The messages of a chat conversation: runs of its author, seeded as their launches leave them. */

import { and, eq } from "drizzle-orm";
import { prefixedId } from "@appstrate/db/ids";
import { chatSessions, chatSessionSpaces } from "@appstrate/db/schema";
import { ASK_USER_TOOL_NAME, type AskedQuestion } from "@appstrate/core/question";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";
import type { MessageClaim } from "../../src/services/chat-messages/claim.ts";
import type { Assistant } from "../../src/services/assistant/assistant.ts";
import { appendTranscriptEntries } from "../../src/services/state/transcript.ts";
import type { TestContext } from "./auth.ts";
import { db } from "./db.ts";
import { seedRun } from "./seed.ts";

/** A conversation of the context's user, opened in `spaceId` and having acted in `touched`. */
export async function seedConversation(
  ctx: TestContext,
  {
    spaceId = ctx.defaultSpaceId,
    touched = [],
  }: { spaceId?: string; touched?: readonly string[] } = {},
): Promise<string> {
  const id = `chs_${crypto.randomUUID().replaceAll("-", "")}`;
  await db.insert(chatSessions).values({ id, orgId: ctx.orgId, userId: ctx.user.id, spaceId });
  if (touched.length > 0) {
    await db
      .insert(chatSessionSpaces)
      .values(touched.map((space) => ({ sessionId: id, spaceId: space, orgId: ctx.orgId })));
  }
  return id;
}

export const said = (role: "user" | "assistant", content: string): TranscriptEntryBody => ({
  kind: "message",
  role,
  parts: [{ type: "text", content }],
});
/** The call of `ask_user` a run ends on, as its message stores it. */
export const askedCall = (id: string, ...questions: AskedQuestion[]): TranscriptEntryBody => ({
  kind: "message",
  role: "assistant",
  parts: [
    { type: "tool_call", id, name: ASK_USER_TOOL_NAME, arguments: { questions }, question: true },
  ],
});
/** What closes an answer. */
export const END: TranscriptEntryBody = {
  kind: "step",
  type: "turn_end",
  level: "info",
  data: { finish_reason: "stop" },
};

type RunOverrides = Partial<Parameters<typeof seedRun>[0]>;

/** A run `chatSessionId` launched, still going, whose end the conversation is owed. */
export const seedLaunchedRun = (
  ctx: TestContext,
  chatSessionId: string | null,
  overrides: RunOverrides = {},
) =>
  seedRun({
    packageId: null,
    orgId: ctx.orgId,
    spaceId: ctx.defaultSpaceId,
    userId: ctx.user.id,
    status: "running",
    originChatSessionId: chatSessionId,
    chatEndOwed: true,
    ...overrides,
  });

/**
 * A message of `chatSessionId` answered by `packageId`, the conversation's last one. It runs in the
 * context's space so that a test tells the rule of messages from the reach of a personal space.
 */
export async function seedMessage(
  ctx: TestContext,
  packageId: string | null,
  chatSessionId: string,
  {
    entries = [said("user", "What did I earn?"), said("assistant", "Plenty.")],
    ...overrides
  }: RunOverrides & { entries?: TranscriptEntryBody[] } = {},
) {
  const run = await seedRun({
    packageId,
    orgId: ctx.orgId,
    spaceId: ctx.defaultSpaceId,
    userId: ctx.user.id,
    status: "success",
    versionRef: "1.0.0",
    messageSessionId: chatSessionId,
    ofAssistant: true,
    messageChoices: {},
    platformCeiling: { permissions: null, spaceIds: null, chatSessionId },
    ...overrides,
  });
  if (entries.length > 0) {
    await appendTranscriptEntries({ orgId: run.orgId }, { runId: run.id }, entries);
  }
  await db
    .update(chatSessions)
    .set({ headRunId: run.id })
    .where(and(eq(chatSessions.id, chatSessionId), eq(chatSessions.orgId, ctx.orgId)));
  return run;
}

/** What the launch of a message `assistant` answers claims, on the conversation as it read it. */
export const messageClaim = (
  { packageId, scope, userId }: Assistant,
  {
    chatSessionId,
    read,
    ...over
  }: Pick<MessageClaim, "chatSessionId" | "read"> & Partial<MessageClaim>,
): MessageClaim => ({
  runId: prefixedId("run"),
  startedAt: new Date(),
  scope,
  userId,
  chatSessionId,
  read,
  previousRunId: read.headRunId,
  entries: [],
  packageId,
  agentScope: null,
  agentName: "My assistant",
  connections: {},
  model: { modelLabel: "Test", modelSource: "org", modelId: "m1", inferenceRoute: "proxy" },
  ceiling: { permissions: null, spaceIds: null, chatSessionId },
  choices: {},
  ...over,
});
