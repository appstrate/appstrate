// SPDX-License-Identifier: Apache-2.0

/**
 * The one message a conversation answers at a time. Taking the turn inserts the message's run and
 * makes it the conversation's head in one transaction, under the lock of the conversation's row:
 * a conversation whose head has not ended takes no other, whoever sends it (a person, a second tab,
 * the platform for a run that ended). A message goes on from the head, or, as another version of one,
 * from what that one went on from.
 *
 * The lock order of a message's writers: `docs/architecture/ASSISTANT.md` § "Lock order".
 */

import { and, asc, eq, or, sql } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { TERMINAL_RUN_STATUSES } from "@appstrate/db/run-status";
import {
  chatSessions,
  organizations,
  packages,
  runs,
  type RunMessageChoices,
  type RunPlatformCeiling,
} from "@appstrate/db/schema";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";
import { lockOrganizationRow, sendTogether, type Tx } from "../../lib/db-helpers.ts";
import { notFound } from "../../lib/errors.ts";
import { savedInteractionMode } from "../../lib/run-conversation.ts";
import type { SpaceScope } from "../../lib/scope.ts";
import { settleAskingRun } from "../run-answer.ts";
import { reopenQuestionNotice } from "../state/notifications.ts";
import { appendTranscriptEntries } from "../state/transcript.ts";
import { headOf } from "./path.ts";
import { deleteMessageRuns } from "./delete.ts";
import { isChatMessage } from "./is-chat-message.ts";

/** What a launch read of the conversation and decided on: the claim compares the row against it. */
export interface ReadConversation {
  spaceId: string | null;
  restricted: boolean;
  /** The head it was sent on: of two sent at once, the second is refused. */
  headRunId: string | null;
}

/** What serves the message, as its run records it. */
type ModelColumns = Pick<
  typeof runs.$inferInsert,
  | "modelLabel"
  | "modelSource"
  | "modelId"
  | "inferenceRoute"
  | "modelCost"
  | "modelCredentialId"
  | "modelConnectionLabel"
  | "payerUserId"
  | "generationConfig"
>;

export interface MessageClaim {
  runId: string;
  /** The person's own space, where their assistant runs. */
  scope: SpaceScope;
  userId: string;
  chatSessionId: string;
  read: ReadConversation;
  /** The run it goes on from: the head read, or what an earlier message it replaces went on from. */
  previousRunId: string | null;
  /** What it opens on that nobody else may write: the answer to the question of the head. */
  entries: readonly TranscriptEntryBody[];
  /** `null`: a preview by a person who has no assistant yet, which creates none. */
  packageId: string | null;
  agentScope: string | null;
  agentName: string | null;
  model: ModelColumns;
  ceiling: RunPlatformCeiling;
  choices: RunMessageChoices;
}

export type ClaimOutcome =
  | { claimed: true }
  | {
      claimed: false;
      /**
       * `in_flight`: the head has not ended; `head_moved`: it is another one; `moved`: the
       * conversation is gone or limited otherwise, or the assistant was deleted.
       */
      reason: "in_flight" | "head_moved" | "moved";
    };

/**
 * Settle the run of the assistant's own a message goes on from, when it is one that asked. Another
 * version of the message that answered it answers it again; no other conversation does. Of a message,
 * the conversation says it all: only its head is answered.
 */
async function settleRepliedRun(
  tx: Tx,
  { scope, userId, chatSessionId }: MessageClaim,
  runId: string,
): Promise<void> {
  await settleAskingRun(tx, scope, runId, {
    actor: { type: "user", id: userId },
    runId: null,
    again: eq(runs.messageSessionId, chatSessionId),
  });
}

interface LockedConversation {
  spaceId: string | null;
  restricted: boolean;
  headRunId: string | null;
  headStatus: (typeof runs.$inferSelect)["status"] | null;
  /** The message goes on from a run that is no message, and that asked. */
  answersRun: boolean;
}

/**
 * The conversation's row, locked after its head and the run the message goes on from (against their
 * deletion alone, which takes them in that order). "again" when another run is the head once the row
 * is held: it comes before the conversation in the lock order, and is not held. Two statements: in
 * one, the planner may lock the conversation between two runs.
 */
async function lockConversation(
  tx: Tx,
  claim: MessageClaim,
  previousRunId: string | null,
): Promise<LockedConversation | null | "again"> {
  const [held, [conversation]] = await sendTogether(
    tx
      .select({ id: runs.id, status: runs.status, messageSessionId: runs.messageSessionId })
      .from(runs)
      .where(
        or(
          eq(runs.id, headOf(claim.scope.orgId, claim.chatSessionId)),
          previousRunId === null ? undefined : eq(runs.id, previousRunId),
        ),
      )
      .orderBy(asc(runs.id))
      .for("key share"),
    tx
      .select({
        spaceId: chatSessions.spaceId,
        restricted: chatSessions.restricted,
        headRunId: chatSessions.headRunId,
      })
      .from(chatSessions)
      .where(
        and(
          eq(chatSessions.id, claim.chatSessionId),
          eq(chatSessions.orgId, claim.scope.orgId),
          eq(chatSessions.userId, claim.userId),
        ),
      )
      .for("update"),
  );
  if (!conversation) return null;
  const answersRun = held.some(
    (run) =>
      run.id === previousRunId &&
      !isChatMessage(run) &&
      (run.status === "input_required" || claim.entries.length > 0),
  );
  const row = { ...conversation, answersRun };
  if (row.headRunId === null) return { ...row, headStatus: null };
  const head = held.find(({ id }) => id === row.headRunId);
  if (!head) return "again";
  if (ended(head.status)) return { ...row, headStatus: head.status };
  // It may have ended during the wait for the conversation.
  const [fresh] = await tx
    .select({ headStatus: runs.status })
    .from(runs)
    .where(eq(runs.id, row.headRunId));
  return { ...row, headStatus: fresh!.headStatus };
}

const ended = (status: LockedConversation["headStatus"]): boolean =>
  status !== null && TERMINAL_RUN_STATUSES.has(status);

/**
 * What the message's INSERT key-shares, taken before the conversation: its deletion holds these rows
 * first. The organization's before the package's, unlike a writer of either: only the organization's
 * deletion excludes a key share, and it goes on to the packages.
 *
 * Returns what the message records of the assistant the launch found, `null` once the person no longer
 * has it: only its deletion ends that.
 */
async function lockParents(tx: Tx, { scope, packageId }: MessageClaim) {
  // `= NULL` finds nothing: a message with no package holds the organization alone.
  const [[organization], [assistant]] = await sendTogether(
    tx
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.id, scope.orgId))
      .for("key share"),
    tx
      .select({ interactionMode: savedInteractionMode })
      .from(packages)
      .where(sql`${packages.id} = ${packageId}`)
      .for("key share"),
  );
  if (!organization) throw notFound("Organization not found");
  return assistant ?? (packageId === null ? { interactionMode: null } : null);
}

/** Take the conversation's turn for the message `claim`; a refusal writes nothing. */
export async function claimMessage(claim: MessageClaim): Promise<ClaimOutcome> {
  for (;;) {
    const outcome = await claimUnlessMoved(claim);
    if (outcome !== "again") return outcome;
  }
}

function claimUnlessMoved(claim: MessageClaim): Promise<ClaimOutcome | "again"> {
  return db.transaction(async (tx): Promise<ClaimOutcome | "again"> => {
    const { read, previousRunId, entries } = claim;
    // One send in all, in this order: each function sends its statements before it awaits any.
    const [assistant, conversation] = await Promise.all([
      lockParents(tx, claim),
      lockConversation(tx, claim, previousRunId),
    ]);
    if (!assistant) return { claimed: false, reason: "moved" };
    if (conversation === "again") return "again";
    if (!conversation) return { claimed: false, reason: "moved" };
    const { headRunId } = conversation;
    // Before the scope: whoever sends has to wait here, not to send again.
    if (headRunId !== null && !ended(conversation.headStatus)) {
      return { claimed: false, reason: "in_flight" };
    }
    if (read.headRunId !== headRunId) return { claimed: false, reason: "head_moved" };
    if (conversation.spaceId !== read.spaceId || conversation.restricted !== read.restricted) {
      return { claimed: false, reason: "moved" };
    }
    if (conversation.answersRun) await settleRepliedRun(tx, claim, previousRunId!);

    const now = new Date();
    const message = tx.$with("message").as(
      tx
        .insert(runs)
        .values({
          id: claim.runId,
          orgId: claim.scope.orgId,
          spaceId: claim.scope.spaceId,
          userId: claim.userId,
          packageId: claim.packageId,
          ofAssistant: true,
          interactionMode: assistant.interactionMode,
          agentScope: claim.agentScope,
          agentName: claim.agentName,
          // Nothing prepares a message: its loop starts with it, so no boot deadline holds it.
          status: "running",
          startedAt: now,
          lastHeartbeatAt: now,
          toolCallCount: 0,
          messageSessionId: claim.chatSessionId,
          messageChoices: claim.choices,
          platformCeiling: claim.ceiling,
          previousRunId,
          conversationId: sql`(SELECT coalesce(continued.conversation_id, continued.id)
            FROM ${runs} continued WHERE continued.id = ${previousRunId})`,
          ...claim.model,
        })
        .returning({ id: runs.id }),
    );
    // `updatedAt` moves with the first entry: a message refused before it reorders no list.
    await tx
      .with(message)
      .update(chatSessions)
      .set({ headRunId: sql`(SELECT ${message.id} FROM ${message})` })
      .where(eq(chatSessions.id, claim.chatSessionId));
    const owner = { runId: claim.runId, messageSessionId: claim.chatSessionId };
    await appendTranscriptEntries(claim.scope, owner, entries, tx);
    return { claimed: true };
  });
}

/**
 * Take back a message that was refused before it was answered: the conversation is what it was, on
 * the head this one had found (`headRunId`), and the question it answered is open again. One that
 * was stopped, and that the conversation has left since (for a message that continues it, or for
 * another version), stays the cancelled message it is: a later one may go back to it as its head.
 */
export async function releaseMessage(
  { runId, scope, chatSessionId }: Pick<MessageClaim, "runId" | "scope" | "chatSessionId">,
  headRunId: string | null,
): Promise<void> {
  await db.transaction(async (tx) => {
    await lockOrganizationRow(tx, scope.orgId);
    const [message] = await tx
      .select({ previousRunId: runs.previousRunId })
      .from(runs)
      .where(eq(runs.id, runId))
      .for("update");
    const taken = await tx
      .update(chatSessions)
      .set({ headRunId })
      .where(and(eq(chatSessions.id, chatSessionId), eq(chatSessions.headRunId, runId)))
      .returning({ id: chatSessions.id });
    if (taken.length === 0) return;
    await deleteMessageRuns(tx, scope.orgId, [runId]);
    if (message?.previousRunId) await reopenQuestionNotice(tx, message.previousRunId);
  });
}
