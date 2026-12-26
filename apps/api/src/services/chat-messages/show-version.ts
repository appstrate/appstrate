// SPDX-License-Identifier: Apache-2.0

/** Going back to another version of a message: the head moves, and nothing is written of it. */

import { and, asc, eq, inArray } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { idleConversation } from "@appstrate/db/conversation-runs";
import { notifySessionUpdate } from "@appstrate/db/conversation-signal";
import { chatSessions, runs } from "@appstrate/db/schema";
import type { ChatPath } from "@appstrate/core/chat-contract";
import { notFound } from "../../lib/errors.ts";
import { appendNotices, type ConversationRef } from "./conversation.ts";
import { runNotices, untoldEnds } from "./owed-runs.ts";
import { endUnder, headMoved, messagesTo, pathOf, readMessageTree, turnInFlight } from "./path.ts";
import { awaitsAnswer } from "./question.ts";

/**
 * Show the version `turnId`, down to the last message under it ({@link endUnder}), while the
 * conversation is on `headTurnId` and no message of it runs. The runs this path is not told of are
 * told by their notices, and resume nothing; those of a path that waits for an answer are told with
 * the answer. One already on screen changes nothing.
 */
export async function showVersion(
  conversation: ConversationRef,
  { turnId, headTurnId }: { turnId: string; headTurnId: string },
): Promise<ChatPath> {
  const { orgId, sessionId } = conversation;
  const tree = await readMessageTree(orgId, sessionId);
  if (!tree?.messages.has(turnId)) throw notFound("Chat message not found");
  if (tree.headRunId !== headTurnId) throw headMoved();
  if (messagesTo(tree, headTurnId).includes(turnId)) return pathOf(tree);

  const headRunId = endUnder(tree, turnId);
  const owner = await db.transaction(async (tx) => {
    // The runs before the conversation, by id: the order in which a deletion takes them.
    await tx
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.orgId, orgId), inArray(runs.id, [headTurnId, headRunId])))
      .orderBy(asc(runs.id))
      .for("key share");
    const mine = and(eq(chatSessions.id, sessionId), eq(chatSessions.orgId, orgId));
    const [row] = await tx
      .select({ headRunId: chatSessions.headRunId, userId: chatSessions.userId })
      .from(chatSessions)
      .where(mine)
      .for("update");
    if (row?.headRunId !== headTurnId) throw headMoved();
    const [idle] = await tx
      .select({ id: chatSessions.id })
      .from(chatSessions)
      .where(and(mine, idleConversation));
    if (!idle) throw turnInFlight();
    await tx.update(chatSessions).set({ headRunId }).where(mine);
    if (!(await awaitsAnswer(orgId, headRunId, tx))) {
      const untold = await untoldEnds(conversation, headRunId, tx);
      await appendNotices(tx, conversation, headRunId, await runNotices(orgId, untold, tx));
    }
    return row;
  });
  notifySessionUpdate(sessionId, orgId, owner.userId);
  return pathOf(tree, headRunId);
}
