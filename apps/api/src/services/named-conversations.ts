// SPDX-License-Identifier: Apache-2.0

/**
 * The named conversations: an exchange of an agent's runs its person replied to from the dashboard.
 * A row of `chat_sessions` that names it, and holds nothing of it: everything else is read from the
 * runs. Whoever writes one here gets back what `notifySessionUpdate` needs once it is committed.
 */

import { and, asc, eq, inArray, isNotNull, sql, type SQL } from "drizzle-orm";
import { FILE_URI_PREFIX, isFileUri } from "@appstrate/core/file-uri";
import type { QuestionReply } from "@appstrate/core/question";
import { db } from "@appstrate/db/client";
import { notifySessionUpdate } from "@appstrate/db/conversation-signal";
import { chatSessions, packages, runs } from "@appstrate/db/schema";
import { mintSessionId } from "@appstrate/shared-types/chat/session-id";
import type { Actor } from "../lib/actor.ts";
import type { Tx } from "../lib/db-helpers.ts";
import { notFound } from "../lib/errors.ts";
import { messagedRunColumns, runsOfConversation, takesMessages } from "../lib/run-conversation.ts";
import type { SpaceScope } from "../lib/scope.ts";
import { inIds } from "../lib/sql-lists.ts";
import { titleFromText } from "./chat-messages/conversation.ts";
import { continuedRunId, type RunContinuation } from "./run-continuation.ts";

/** Who `notifySessionUpdate` tells of a conversation. */
export interface NamedConversation {
  id: string;
  orgId: string;
  userId: string;
}

const named = { id: chatSessions.id, orgId: chatSessions.orgId, userId: chatSessions.userId };

export function announceConversations(conversations: readonly NamedConversation[]): void {
  for (const { id, orgId, userId } of conversations) notifySessionUpdate(id, orgId, userId);
}

/** What the person at the dashboard replies with: a message, or their answer to a question. */
export interface DashboardReply {
  /** The value they gave the message field, of the type the agent declares; null when not theirs. */
  message: unknown;
  answer: QuestionReply | undefined;
}

/**
 * The words of a reply that are the person's own: a text, not a file or a value of another type
 * ({@link firstWords} reads the same), and not the choices of a question, which are its agent's.
 */
function wordsOf({ message, answer }: DashboardReply): string | null {
  if (typeof message === "string" && !isFileUri(message)) return message;
  const answers = answer && "answers" in answer ? answer.answers : [];
  return answers.find((given) => given.text !== undefined)?.text ?? null;
}

/** The first message `userId` wrote themselves in the exchange `exchangeId`. */
async function firstWords(
  tx: Tx,
  { orgId, spaceId }: SpaceScope,
  exchangeId: string,
  userId: string,
): Promise<string | null> {
  const message = sql<string>`${runs.input} ->> ${runs.messageField}`;
  const [first] = await tx
    .select({ message })
    .from(runs)
    .where(
      and(
        eq(runs.orgId, orgId),
        eq(runs.spaceId, spaceId),
        runsOfConversation(exchangeId),
        eq(runs.userId, userId),
        sql`${runs.messageField} = ANY(${runs.authoredFields})`,
        sql`jsonb_typeof(${runs.input} -> ${runs.messageField}) = 'string'`,
        sql`NOT starts_with(${message}, ${FILE_URI_PREFIX})`,
        sql`${message} ~ '\\S'`,
      ),
    )
    .orderBy(asc(runs.startedAt), asc(runs.id))
    .limit(1);
  return first?.message ?? null;
}

/**
 * Name the exchange its person replies to, or put its conversation back in their list, in the
 * transaction that creates the replying run. Null, and nothing written, unless both the run that
 * opened the exchange and the one continued take their messages: a colleague's run changes nothing
 * of it, and a conversation found is always its opener's. The caller holds the admission of runs,
 * under which it found both runs stored, and has locked neither yet
 * (`docs/architecture/ASSISTANT.md` § "Lock order").
 */
export async function nameExchange(
  tx: Tx,
  scope: SpaceScope,
  actor: Actor | null,
  continuation: RunContinuation,
  reply: DashboardReply,
): Promise<NamedConversation | null> {
  if (actor?.type !== "user") return null;
  const { orgId, spaceId } = scope;
  const { conversationId: exchangeId } = continuation;
  const judged = await tx
    .select(messagedRunColumns)
    .from(runs)
    .leftJoin(packages, eq(packages.id, runs.packageId))
    .where(
      and(
        eq(runs.orgId, orgId),
        eq(runs.spaceId, spaceId),
        inArray(runs.id, [exchangeId, continuedRunId(continuation)]),
      ),
    );
  if (!judged.every((run) => takesMessages(actor, run))) return null;

  const words = (await firstWords(tx, scope, exchangeId, actor.id)) ?? wordsOf(reply);
  const [conversation] = await tx
    .insert(chatSessions)
    .values({
      id: mintSessionId(),
      orgId,
      userId: actor.id,
      spaceId,
      exchangeId,
      title: titleFromText((words ?? "").trim()),
    })
    .onConflictDoUpdate({
      target: chatSessions.exchangeId,
      targetWhere: isNotNull(chatSessions.exchangeId),
      set: { unlisted: false, updatedAt: new Date() },
    })
    .returning(named);
  return conversation!;
}

/**
 * A run of the exchange ended: its conversation moves up. After the end is committed, which holds
 * the run: a conversation comes before the runs in the lock order. One deleted meanwhile is not found.
 */
export async function recordExchangeEnd(run: {
  orgId: string;
  userId: string | null;
  conversationId: string | null;
}): Promise<void> {
  const { orgId, userId, conversationId } = run;
  if (conversationId === null || userId === null) return;
  const moved = await db
    .update(chatSessions)
    .set({ updatedAt: new Date() })
    .where(
      and(
        eq(chatSessions.exchangeId, conversationId),
        eq(chatSessions.orgId, orgId),
        eq(chatSessions.userId, userId),
      ),
    )
    .returning(named);
  announceConversations(moved);
}

/**
 * Rename a named conversation of `userId`, take it off their chat list or put it back; anyone else's
 * and the assistant's do not exist here. It keeps its last activity.
 */
export async function updateNamedConversation(
  { orgId, spaceId }: SpaceScope,
  id: string,
  userId: string,
  { title, listed }: { title?: string | undefined; listed?: boolean | undefined },
): Promise<void> {
  const updated = await db
    .update(chatSessions)
    .set({ title, unlisted: listed === undefined ? undefined : !listed })
    .where(
      and(
        eq(chatSessions.id, id),
        eq(chatSessions.orgId, orgId),
        eq(chatSessions.spaceId, spaceId),
        eq(chatSessions.userId, userId),
        isNotNull(chatSessions.exchangeId),
      ),
    )
    .returning(named);
  if (updated.length === 0) throw notFound("Conversation not found");
  announceConversations(updated);
}

/** Delete the named conversations `which` keeps, locked in id order, before any of their runs is. */
export async function deleteNamedConversations(tx: Tx, which: SQL): Promise<NamedConversation[]> {
  const conversations = await tx
    .select(named)
    .from(chatSessions)
    .where(and(which, isNotNull(chatSessions.exchangeId)))
    .orderBy(asc(chatSessions.id))
    .for("update");
  if (conversations.length > 0) {
    await tx.delete(chatSessions).where(
      inIds(
        chatSessions.id,
        conversations.map(({ id }) => id),
      ),
    );
  }
  return conversations;
}
