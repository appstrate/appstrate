// SPDX-License-Identifier: Apache-2.0

/**
 * The one message a conversation answers at a time. Taking the turn inserts the message's run and
 * makes it the conversation's head in one transaction, under the lock of the conversation's row:
 * a conversation whose head has not ended takes no other, whoever sends it (a person, a second tab,
 * the platform for a run that ended).
 *
 * The lock order of a message's writers: `docs/architecture/ASSISTANT.md` § "Lock order".
 */

import { and, eq, sql } from "drizzle-orm";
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
import { lockOrganizationRow, type Tx } from "../../lib/db-helpers.ts";
import type { SpaceScope } from "../../lib/scope.ts";
import { ofAssistantSql } from "../assistant/lock.ts";
import { deleteMessageRuns } from "./delete.ts";

/** What a launch read of the conversation and decided on: the claim compares the row against it. */
export interface ReadConversation {
  spaceId: string | null;
  restricted: boolean;
  /** It answers the last message it read: of two sent at once, the second is refused. */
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
  /** `null`: a preview by a person who has no assistant yet, which creates none. */
  packageId: string | null;
  agentScope: string | null;
  agentName: string | null;
  model: ModelColumns;
  ceiling: RunPlatformCeiling;
  choices: RunMessageChoices;
}

export type ClaimOutcome =
  | { claimed: true; previousRunId: string | null }
  | {
      claimed: false;
      /** `in_flight`: the head has not ended; `moved`: the conversation is no longer what was read. */
      reason: "in_flight" | "moved";
    };

interface LockedConversation {
  spaceId: string | null;
  restricted: boolean;
  headRunId: string | null;
  headStatus: (typeof runs.$inferSelect)["status"] | null;
  headConversationId: string | null;
}

/**
 * The conversation's row, locked, with its head locked before it (against its deletion alone, which
 * takes both in that order). A wait on the conversation leaves the head as it was before the wait:
 * one that is not seen ended is read again, now that no message can be added. "again" when another
 * run is the head since: it comes before the conversation in the lock order, and is not held.
 */
async function lockConversation(
  tx: Tx,
  claim: MessageClaim,
): Promise<LockedConversation | null | "again"> {
  const mine = and(
    eq(chatSessions.id, claim.chatSessionId),
    eq(chatSessions.orgId, claim.scope.orgId),
    eq(chatSessions.userId, claim.userId),
  );
  const head = tx.$with("head").as(
    tx
      .select({ id: runs.id, status: runs.status, conversationId: runs.conversationId })
      .from(runs)
      .where(
        eq(
          runs.id,
          sql`(${tx.select({ headRunId: chatSessions.headRunId }).from(chatSessions).where(mine)})`,
        ),
      )
      .for("key share"),
  );
  const [row] = await tx
    .with(head)
    .select({
      spaceId: chatSessions.spaceId,
      restricted: chatSessions.restricted,
      headRunId: chatSessions.headRunId,
      seenHeadId: head.id,
      headStatus: head.status,
      headConversationId: head.conversationId,
    })
    .from(chatSessions)
    .leftJoin(head, sql`true`)
    .where(mine)
    .for("update", { of: chatSessions });
  if (!row) return null;
  if (row.headRunId === null) return { ...row, headStatus: null, headConversationId: null };
  if (row.headRunId !== row.seenHeadId) return "again";
  if (ended(row.headStatus)) return row;
  const [fresh] = await tx
    .select({ headStatus: runs.status, headConversationId: runs.conversationId })
    .from(runs)
    .where(eq(runs.id, row.headRunId));
  return { ...row, ...fresh };
}

const ended = (status: LockedConversation["headStatus"]): boolean =>
  status !== null && TERMINAL_RUN_STATUSES.has(status);

/**
 * What the message's INSERT key-shares, taken before the conversation: its deletion holds these rows
 * first. The organization's before the package's, unlike a writer of either: only the organization's
 * deletion excludes a key share, and it goes on to the packages.
 */
async function lockParents(tx: Tx, { scope, packageId }: MessageClaim): Promise<void> {
  await tx
    .select({ id: organizations.id })
    .from(organizations)
    .where(eq(organizations.id, scope.orgId))
    .for("key share");
  if (packageId === null) return;
  await tx
    .select({ id: packages.id })
    .from(packages)
    .where(eq(packages.id, packageId))
    .for("key share");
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
    await lockParents(tx, claim);
    const conversation = await lockConversation(tx, claim);
    if (conversation === "again") return "again";
    if (!conversation) return { claimed: false, reason: "moved" };
    const { headRunId } = conversation;
    // Before the scope: whoever sends has to wait here, not to send again.
    if (headRunId !== null && !ended(conversation.headStatus)) {
      return { claimed: false, reason: "in_flight" };
    }
    const { read } = claim;
    if (read.headRunId !== headRunId) {
      return { claimed: false, reason: "in_flight" };
    }
    if (conversation.spaceId !== read.spaceId || conversation.restricted !== read.restricted) {
      return { claimed: false, reason: "moved" };
    }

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
          ofAssistant: claim.packageId === null ? true : ofAssistantSql(claim.packageId),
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
          previousRunId: headRunId,
          conversationId: headRunId && (conversation.headConversationId ?? headRunId),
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
    return { claimed: true, previousRunId: headRunId };
  });
}

/**
 * Take back a message that was refused before anything of it was stored: the conversation is what
 * it was, and its next message continues the head this one had found. One that was stopped, and that
 * another message continues since, stays the cancelled message it is.
 */
export async function releaseMessage(
  { runId, scope, chatSessionId }: Pick<MessageClaim, "runId" | "scope" | "chatSessionId">,
  previousRunId: string | null,
): Promise<void> {
  await db.transaction(async (tx) => {
    await lockOrganizationRow(tx, scope.orgId);
    await tx.select({ id: runs.id }).from(runs).where(eq(runs.id, runId)).for("update");
    const taken = await tx
      .update(chatSessions)
      .set({ headRunId: previousRunId })
      .where(and(eq(chatSessions.id, chatSessionId), eq(chatSessions.headRunId, runId)))
      .returning({ id: chatSessions.id });
    if (taken.length > 0) await deleteMessageRuns(tx, scope.orgId, [runId]);
  });
}
