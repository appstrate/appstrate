// SPDX-License-Identifier: Apache-2.0

/** Going back to another version of a message: the head moves, and nothing is written of it. */

import { and, asc, eq, inArray } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { notifySessionUpdate } from "@appstrate/db/conversation-signal";
import { withAssistant } from "@appstrate/db/conversation-spaces";
import { chatSessions, runs } from "@appstrate/db/schema";
import type { ChatPath } from "@appstrate/core/chat-contract";
import { notFound } from "../../lib/errors.ts";
import { appendNotices, lockIdle, type ConversationRef } from "./conversation.ts";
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
  const userId = await db.transaction(async (tx) => {
    // The runs before the conversation, by id: the order in which a deletion takes them.
    await tx
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.orgId, orgId), inArray(runs.id, [headTurnId, headRunId])))
      .orderBy(asc(runs.id))
      .for("key share");
    const locked = await lockIdle(tx, conversation);
    if (locked?.headRunId !== headTurnId) throw headMoved();
    if (!locked.idle) throw turnInFlight();
    await tx
      .update(chatSessions)
      .set({ headRunId })
      .where(and(eq(chatSessions.id, sessionId), withAssistant));
    if (!(await awaitsAnswer(orgId, headRunId, tx))) {
      const untold = await untoldEnds(conversation, headRunId, tx);
      await appendNotices(tx, conversation, headRunId, await runNotices(orgId, untold, tx));
    }
    return locked.userId;
  });
  notifySessionUpdate(sessionId, orgId, userId);
  return pathOf(tree, headRunId);
}
