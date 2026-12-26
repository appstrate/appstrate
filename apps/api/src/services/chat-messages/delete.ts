// SPDX-License-Identifier: Apache-2.0

/** A conversation deleted with its messages: a message goes with its conversation, and only with it. */

import { and, asc, eq, sql, type SQL } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { notifySessionUpdate } from "@appstrate/db/conversation-signal";
import { chatSessions, fileLinks, files, runs } from "@appstrate/db/schema";
import { lockOrganizationRow, type Tx } from "../../lib/db-helpers.ts";
import { chunks, inIds } from "../../lib/sql-lists.ts";
import { detachOrDeleteContainedFiles } from "../files.ts";
import { abortRun } from "../run-tracker.ts";
import { reopenQuestionNotices } from "../state/notifications.ts";

/**
 * Clear what the runs launched by `runIds`, about to be deleted, say of them, in one write. The
 * cascades would take one per column, and Postgres checks every foreign key of a row its own
 * transaction already wrote: it would wait for the run's package, which comes first in the lock order.
 */
export async function forgetLaunchers(tx: Tx, runIds: readonly string[]): Promise<void> {
  const launched = inIds(runs.originRunId, runIds);
  // In id order: the UPDATE follows its plan's.
  await tx
    .select({ id: runs.id })
    .from(runs)
    .where(launched)
    .orderBy(asc(runs.id))
    .for("no key update");
  await tx
    .update(runs)
    .set({
      originRunId: null,
      originChatSessionId: null,
      rootRunId: sql`CASE WHEN ${inIds(runs.rootRunId, runIds)} THEN NULL ELSE ${runs.rootRunId} END`,
    })
    .where(launched);
}

/** The files of `runIds`, about to be deleted: one another run still reads is kept. */
export async function releaseRunFiles(
  tx: Tx,
  orgId: string,
  runIds: readonly string[],
): Promise<void> {
  // Before the files: what a deleted run read is kept for no one.
  await tx.delete(fileLinks).where(inIds(fileLinks.consumerRunId, runIds));
  const holding = await tx
    .selectDistinct({ id: files.runId })
    .from(files)
    .where(inIds(files.runId, runIds));
  for (const some of chunks(holding.map((row) => row.id!))) {
    await detachOrDeleteContainedFiles({ runIds: some, orgId }, tx);
  }
}

/**
 * Delete the runs `runIds`, messages all, their files first ({@link releaseRunFiles}).
 * A message has no workspace of its own to clear. Returns the runs they went on from, for the caller
 * to reopen their questions last ({@link reopenQuestionNotices}).
 */
export async function deleteMessageRuns(
  tx: Tx,
  orgId: string,
  runIds: readonly string[],
): Promise<string[]> {
  if (runIds.length === 0) return [];
  await forgetLaunchers(tx, runIds);
  await releaseRunFiles(tx, orgId, runIds);
  const deleted = await tx
    .delete(runs)
    .where(and(eq(runs.orgId, orgId), inIds(runs.id, runIds)))
    .returning({ previousRunId: runs.previousRunId });
  return deleted.flatMap(({ previousRunId }) => previousRunId ?? []);
}

/**
 * The messages `ofThem`, then their conversations `which`, locked until `tx` ends. `crossed`: a
 * message was claimed between the two. Its run comes before its conversation in the lock order, so
 * it is not waited for here.
 */
export async function lockConversations(tx: Tx, ofThem: SQL, which: SQL) {
  const messages = () => tx.select({ id: runs.id }).from(runs).where(ofThem).orderBy(asc(runs.id));
  const messageIds = (await messages().for("update")).map(({ id }) => id);
  const conversations = await tx
    .select({ userId: chatSessions.userId, headRunId: chatSessions.headRunId })
    .from(chatSessions)
    .where(which)
    .orderBy(asc(chatSessions.id))
    .for("update");
  const held = new Set(messageIds);
  const crossed = (await messages()).some(({ id }) => !held.has(id));
  return { messageIds, conversations, crossed };
}

/**
 * Delete the conversation, what it holds and its messages. A message still answering is stopped
 * first and has nothing left to write to. The lock order: `docs/architecture/ASSISTANT.md` § "Lock
 * order".
 */
export async function deleteConversation(orgId: string, chatSessionId: string): Promise<void> {
  while (!(await deleteUnlessAnswering(orgId, chatSessionId)));
}

/** False when a message was claimed before the conversation was held: the whole starts again. */
async function deleteUnlessAnswering(orgId: string, chatSessionId: string): Promise<boolean> {
  const conversation = await db.transaction(async (tx) => {
    await lockOrganizationRow(tx, orgId);
    const { messageIds, conversations, crossed } = await lockConversations(
      tx,
      and(eq(runs.messageSessionId, chatSessionId), eq(runs.orgId, orgId))!,
      and(eq(chatSessions.id, chatSessionId), eq(chatSessions.orgId, orgId))!,
    );
    const [row] = conversations;
    if (!row) return null;
    if (row.headRunId) abortRun(row.headRunId);
    if (crossed) return "again" as const;
    const previousRunIds = await deleteMessageRuns(tx, orgId, messageIds);
    await detachOrDeleteContainedFiles({ chatSessionId, orgId }, tx);
    await tx.delete(chatSessions).where(eq(chatSessions.id, chatSessionId));
    await reopenQuestionNotices(tx, previousRunIds);
    return row;
  });
  if (conversation === "again") return false;
  if (conversation) notifySessionUpdate(chatSessionId, orgId, conversation.userId);
  return true;
}
