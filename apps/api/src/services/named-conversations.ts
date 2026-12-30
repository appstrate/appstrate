// SPDX-License-Identifier: Apache-2.0

/**
 * The named conversations: an exchange of an agent's runs its person replied to from the dashboard.
 * A row of `chat_sessions` that names it, and holds nothing of it: everything else is read from the
 * runs.
 */

import { and, asc, eq, inArray, isNotNull, sql, type SQL } from "drizzle-orm";
import { FILE_URI_PREFIX, isFileUri } from "@appstrate/core/file-uri";
import { db } from "@appstrate/db/client";
import { notifySessionUpdate, notifySessionUpdateIn } from "@appstrate/db/conversation-signal";
import { chatSessions, packages, runs } from "@appstrate/db/schema";
import { mintSessionId } from "@appstrate/shared-types/chat/session-id";
import type { Tx } from "../lib/db-helpers.ts";
import { notFound } from "../lib/errors.ts";
import { messagedRunColumns, runsOfConversation, takesMessages } from "../lib/run-conversation.ts";
import type { SpaceScope } from "../lib/scope.ts";
import { titleFromText } from "./chat-messages/conversation.ts";
import { continuedRunId, type RunContinuation } from "./run-continuation.ts";
import type { CreateRunParams } from "./state/runs.ts";

/** What the person at the dashboard replies with: a message, or their answer to a question. */
type DashboardReply = Pick<
  CreateRunParams,
  "actor" | "input" | "messageField" | "authoredFields" | "givenAnswer"
>;

/**
 * The words of a reply that are the person's own: a text, not a file or a value of another type
 * ({@link firstWords} reads the same), and not the choices of a question, which are its agent's.
 */
function wordsOf(reply: DashboardReply): string | null {
  const { input, messageField, authoredFields, givenAnswer } = reply;
  const message = messageField && authoredFields?.includes(messageField) && input?.[messageField];
  if (typeof message === "string" && !isFileUri(message)) return message;
  const answers = givenAnswer && "answers" in givenAnswer ? givenAnswer.answers : [];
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
 * transaction that creates the replying run. Nothing is written unless both the run that opened the
 * exchange and the one continued take their messages: a conversation found is always its opener's.
 * The caller holds the admission of runs, so no other reply names it meanwhile, and has locked neither
 * run (`docs/architecture/ASSISTANT.md` § "Lock order").
 */
export async function nameExchange(
  tx: Tx,
  scope: SpaceScope,
  reply: DashboardReply,
  continuation: RunContinuation,
): Promise<void> {
  const { actor } = reply;
  if (actor?.type !== "user") return;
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
  if (!judged.every((run) => takesMessages(actor, run))) return;

  const [named] = await tx
    .update(chatSessions)
    .set({ unlisted: false, updatedAt: new Date() })
    .where(and(eq(chatSessions.orgId, orgId), eq(chatSessions.exchangeId, exchangeId)))
    .returning({ id: chatSessions.id });
  const id = named?.id ?? mintSessionId();
  if (!named) {
    const words = (await firstWords(tx, scope, exchangeId, actor.id)) ?? wordsOf(reply);
    const title = titleFromText((words ?? "").trim());
    await tx
      .insert(chatSessions)
      .values({ id, orgId, userId: actor.id, spaceId, exchangeId, title });
  }
  await notifySessionUpdateIn(tx, id, orgId, actor.id);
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
  const [moved] = await db
    .update(chatSessions)
    .set({ updatedAt: new Date() })
    .where(
      and(
        eq(chatSessions.exchangeId, conversationId),
        eq(chatSessions.orgId, orgId),
        eq(chatSessions.userId, userId),
      ),
    )
    .returning({ id: chatSessions.id });
  if (moved) notifySessionUpdate(moved.id, orgId, userId);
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
  const [updated] = await db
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
    .returning({ id: chatSessions.id });
  if (!updated) throw notFound("Conversation not found");
  notifySessionUpdate(id, orgId, userId);
}

/**
 * Delete the named conversations of `orgId` that `which` keeps, before any of their runs is. The
 * caller holds the admission of runs, as whoever else locks several conversations does.
 */
export async function deleteNamedConversations(tx: Tx, orgId: string, which: SQL): Promise<void> {
  const deleted = await tx
    .delete(chatSessions)
    .where(and(eq(chatSessions.orgId, orgId), which, isNotNull(chatSessions.exchangeId)))
    .returning({ userId: chatSessions.userId, id: chatSessions.id });
  // One signal for each person: any of them has their whole list read again.
  for (const [userId, id] of new Map(deleted.map((row) => [row.userId, row.id]))) {
    await notifySessionUpdateIn(tx, id, orgId, userId);
  }
}
