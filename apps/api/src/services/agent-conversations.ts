// SPDX-License-Identifier: Apache-2.0

/**
 * The agent conversations: what a person sends an agent from their chat. A row of `chat_sessions`
 * whose messages are runs of one exchange, on the branch that ends on its `head_run_id`, from the
 * first one sent in it. Each run is made the last message of one conversation at most, when it is
 * created, so no two of them ever end on the same run.
 */

import { and, eq, inArray, isNotNull, lte, sql, type SQL } from "drizzle-orm";
import type { Context } from "hono";
import { chatActsIn, type AgentConversationState } from "@appstrate/core/chat-contract";
import { canReadRuns } from "@appstrate/core/permissions";
import { asRecord } from "@appstrate/core/safe-json";
import { readAgentAppearance } from "@appstrate/core/validation";
import { db } from "@appstrate/db/client";
import { notifySessionUpdate, notifySessionUpdateIn } from "@appstrate/db/conversation-signal";
import { ACTIVE_RUN_STATUSES } from "@appstrate/db/run-status";
import { chatSessions, packages, runs } from "@appstrate/db/schema";
import type { EnrichedRun } from "@appstrate/shared-types";
import type { AppEnv } from "../types/index.ts";
import { actorOwns, getActor } from "../lib/actor.ts";
import type { Tx } from "../lib/db-helpers.ts";
import { invalidRequest, notFound } from "../lib/errors.ts";
import { getPackageDisplayName, orgOrSystemFilter } from "../lib/package-helpers.ts";
import { callerPermissions, CHAT_READ_PERMISSION } from "../lib/permissions.ts";
import { messagedRunColumns, takesMessages } from "../lib/run-exchange.ts";
import { getSpaceScope, type SpaceScope } from "../lib/scope.ts";
import {
  assertDashboardSession,
  isDashboardSession,
} from "../middleware/require-dashboard-session.ts";
import { permissionDenied } from "../middleware/require-permission.ts";
import { titleFromText } from "./chat-messages/conversation.ts";
import { headMoved, onPath, pathTo } from "./chat-messages/path.ts";
import { placedSql } from "./package-activation.ts";
import { unreadRunCondition } from "./state/run-reads.ts";
import type { CreateRunParams } from "./state/runs.ts";

/**
 * The conversation of its person that a launch from the dashboard is a message of: the one it names
 * by `id`, or the one that ends on the run it goes after, continued or relaunched (`lastRunId`). A
 * first message goes after none.
 */
export type ConversationMove =
  | {
      id: string;
      lastRunId?: string | undefined;
      /** Whether it is opened when no conversation has the id. */
      opens: boolean;
    }
  | { id?: undefined; lastRunId: string };

/**
 * Refuse a launch with `agent_conversation_id` where its caller cannot send in their chat or read
 * their runs, which seeing the conversation and going on with it both ask for, or where the run it
 * continues takes no messages from them.
 */
export async function assertSendsInChat(
  c: Context<AppEnv>,
  previousRunId: string | undefined,
): Promise<void> {
  assertDashboardSession(c);
  const permissions = callerPermissions(c);
  if (!chatActsIn([...permissions])) throw permissionDenied(c, "chat:write");
  if (!canReadRuns((permission) => permissions.has(permission))) {
    throw permissionDenied(c, "runs:read");
  }
  if (previousRunId === undefined) return;
  const { orgId, spaceId } = getSpaceScope(c);
  const [run] = await db
    .select(messagedRunColumns)
    .from(runs)
    .leftJoin(packages, eq(packages.id, runs.packageId))
    .where(and(eq(runs.id, previousRunId), eq(runs.orgId, orgId), eq(runs.spaceId, spaceId)));
  if (!run || !takesMessages(getActor(c), run)) {
    throw invalidRequest(
      `Run '${previousRunId}' takes no messages from you`,
      "agent_conversation_id",
    );
  }
}

/**
 * The words of a message that are the person's own: a text, not a value of another type, and not the
 * choices of a question, which are its agent's.
 */
function wordsOf(run: CreateRunParams): string {
  const { message, messageAuthored, input, messageField, authoredFields, answer } = run;
  if (message && messageAuthored) return message.text;
  const text = messageField && authoredFields?.includes(messageField) && input?.[messageField];
  if (typeof text === "string") return text;
  const answers = answer && "answers" in answer ? answer.answers : [];
  return answers.find((given) => given.text !== undefined)?.text ?? "";
}

const conversationNotFound = () => notFound("Conversation not found");

/** The conversation a run is a message of, held until that run is created. */
export interface HeldConversation {
  id: string;
  userId: string;
  /** What it is opened with; null for one that exists. */
  opening: { title: string | null } | null;
}

/**
 * Hold the conversation the launch moves, among those of its person with an agent in the space: the
 * one asked for, or the one that ends on the run it goes on from. Null: the run is a message of none.
 * Taken before the run that asked (`docs/architecture/ASSISTANT.md` § "Lock order").
 */
export async function holdConversation(
  tx: Tx,
  { orgId, spaceId }: SpaceScope,
  message: CreateRunParams,
): Promise<HeldConversation | null> {
  const { actor, conversation } = message;
  if (!conversation || actor?.type !== "user") return null;
  const [held] = await tx
    .select({ id: chatSessions.id, headRunId: chatSessions.headRunId })
    .from(chatSessions)
    .where(
      and(
        conversation.id === undefined
          ? eq(chatSessions.headRunId, conversation.lastRunId)
          : eq(chatSessions.id, conversation.id),
        eq(chatSessions.orgId, orgId),
        eq(chatSessions.spaceId, spaceId),
        eq(chatSessions.userId, actor.id),
        isNotNull(chatSessions.exchangeId),
      ),
    )
    .for("update");
  if (held) {
    if (held.headRunId !== conversation.lastRunId) throw headMoved();
    return { id: held.id, userId: actor.id, opening: null };
  }
  if (conversation.id === undefined) return null;
  if (!conversation.opens) throw conversationNotFound();
  const title = titleFromText(wordsOf(message).trim());
  return { id: conversation.id, userId: actor.id, opening: { title } };
}

/**
 * Make the run just created the last message of the conversation held for it, which follows it to its
 * exchange: another one when it relaunches a message that continued none.
 */
export async function moveConversation(
  tx: Tx,
  { orgId, spaceId }: SpaceScope,
  { id, userId, opening }: HeldConversation,
  run: { id: string; exchangeId: string; startedAt: Date },
): Promise<void> {
  const last = { headRunId: run.id, exchangeId: run.exchangeId, updatedAt: run.startedAt };
  if (opening) {
    const opened = await tx
      .insert(chatSessions)
      // Its messages are the runs of its branch from this one on, which `created_at` marks exactly.
      .values({ ...last, ...opening, id, orgId, spaceId, userId, createdAt: run.startedAt })
      .onConflictDoNothing()
      .returning({ id: chatSessions.id });
    // The id is another conversation's, whoever's it is.
    if (opened.length === 0) throw conversationNotFound();
  } else {
    await tx
      .update(chatSessions)
      .set(last)
      .where(and(eq(chatSessions.id, id), eq(chatSessions.orgId, orgId)));
  }
  await notifySessionUpdateIn(tx, id, orgId, userId);
}

/**
 * A run ended: the conversation it is the last message of moves up. Once the end is committed, which
 * holds the run: a conversation comes before the runs in the lock order.
 */
export async function recordLastMessageEnd(run: { id: string; orgId: string }): Promise<void> {
  const [moved] = await db
    .update(chatSessions)
    .set({ updatedAt: new Date() })
    .where(
      and(
        eq(chatSessions.headRunId, run.id),
        eq(chatSessions.orgId, run.orgId),
        isNotNull(chatSessions.exchangeId),
      ),
    )
    .returning({ id: chatSessions.id, userId: chatSessions.userId });
  if (moved) notifySessionUpdate(moved.id, run.orgId, moved.userId);
}

/**
 * The agent conversation of the caller that `run` is a message of, by id: `run` is on its branch, and
 * no older than its first message. Null too for who does not read their chat there.
 */
export async function conversationOfRun(
  c: Context<AppEnv>,
  run: EnrichedRun,
  permissions: ReadonlySet<string>,
): Promise<string | null> {
  const actor = getActor(c);
  if (!actorOwns(actor, run)) return null;
  if (!isDashboardSession(c) || !permissions.has(CHAT_READ_PERMISSION)) return null;
  const [conversation] = await db
    .select({ id: chatSessions.id })
    .from(chatSessions)
    .innerJoin(runs, and(eq(runs.id, run.id), eq(runs.orgId, run.orgId)))
    .where(
      and(
        eq(chatSessions.exchangeId, run.exchange_id ?? run.id),
        eq(chatSessions.orgId, run.orgId),
        eq(chatSessions.userId, actor.id),
        lte(chatSessions.createdAt, runs.startedAt),
        onPath(runs.id, pathTo(run.orgId, sql`${chatSessions.headRunId}`)),
      ),
    );
  return conversation?.id ?? null;
}

/**
 * What the last messages `headRunIds` of agent conversations of `userId` say of them, by run, in one
 * read.
 */
export async function agentConversationStates(
  orgId: string,
  userId: string,
  headRunIds: readonly string[],
): Promise<Map<string, AgentConversationState>> {
  if (headRunIds.length === 0) return new Map();
  const rows = await db
    .select({
      runId: runs.id,
      runNumber: runs.runNumber,
      status: runs.status,
      unread: unreadRunCondition({ type: "user", id: userId }).mapWith(Boolean),
      packageId: runs.packageId,
      agentName: runs.agentName,
      agent: { id: packages.id, draftManifest: packages.draftManifest },
    })
    .from(runs)
    .leftJoin(
      packages,
      and(eq(packages.id, runs.packageId), orgOrSystemFilter(orgId), placedSql(runs.spaceId)),
    )
    .where(and(eq(runs.orgId, orgId), inArray(runs.id, [...headRunIds])));
  return new Map(
    rows.map(({ runId, runNumber, status, unread, packageId, agentName, agent }) => [
      runId,
      {
        runNumber,
        generating: ACTIVE_RUN_STATUSES.has(status),
        unread,
        agent: {
          packageId,
          // An agent its space no longer holds keeps the name its run was stamped with.
          ...(agent
            ? {
                display_name: getPackageDisplayName(agent),
                ...readAgentAppearance(asRecord(agent.draftManifest)),
              }
            : { display_name: agentName ?? packageId, icon: null, color: null }),
        },
      },
    ]),
  );
}

/**
 * Delete the agent conversations of `orgId`, or those `which` keeps, before any of their runs is. The
 * caller holds the admission of runs, as whoever else locks several conversations does.
 */
export async function deleteAgentConversations(tx: Tx, orgId: string, which?: SQL): Promise<void> {
  const deleted = await tx
    .delete(chatSessions)
    .where(and(eq(chatSessions.orgId, orgId), which, isNotNull(chatSessions.exchangeId)))
    .returning({ userId: chatSessions.userId, id: chatSessions.id });
  // One signal for each person: any of them has their whole list read again.
  for (const [userId, id] of new Map(deleted.map((row) => [row.userId, row.id]))) {
    await notifySessionUpdateIn(tx, id, orgId, userId);
  }
}
