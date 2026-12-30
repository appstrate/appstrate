// SPDX-License-Identifier: Apache-2.0

import { and, eq, inArray, isNotNull, isNull, count, min, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "@appstrate/db/client";
import { notifySessionUpdate } from "@appstrate/db/conversation-signal";
import {
  chatSessions,
  notifications,
  runs,
  runReads,
  organizationMembers,
  packages,
} from "@appstrate/db/schema";
import { scopedWhere, type DbOrTx, type Tx } from "../../lib/db-helpers.ts";
import { logger } from "../../lib/logger.ts";
import { getErrorMessage } from "@appstrate/core/errors";
import type { AskedQuestion } from "@appstrate/core/question";
import type { RunStatus } from "@appstrate/core/run-status";
import { runModelErrorWire, type RunModelError } from "@appstrate/shared-types";
import { actorMatch, type Actor } from "../../lib/actor.ts";
import type { SpaceScope } from "../../lib/scope.ts";
import type { SpaceGrant } from "../../lib/permissions.ts";
import { ORG_ROLES_WITH_FULL_ACCESS } from "@appstrate/core/permissions";
import { runsOfConversation } from "../../lib/run-conversation.ts";
import { runReadCondition } from "../../lib/run-visibility.ts";
import { askingColumns, type ExpectedAnswerer } from "../run-answer.ts";
import { notifyRunAsked, notifyRunFinished } from "./notifications.ts";

// --- Run read state ---
//
// Per recipient, in `run_reads`: a finished run is unread for its recipient
// until they open it. Every reader goes through `unreadRunCondition` (a run's
// `unread`, an agent's and a schedule's `unread_count`, `?unread=true`); every
// writer is below. Reading a run also reads the failure notice it is the latest
// run of: opening that run is how the failures it counts are acknowledged,
// wherever they were seen.

/** Match the caller's own `run_reads` rows by their recipient tuple. */
function recipientFilter(actor: Actor): SQL {
  return actorMatch(actor, { typeCol: runReads.recipientType, idCol: runReads.recipientId });
}

/**
 * Whether a `run_reads` row is of a run that comes before `runId` in its conversation, in the order
 * of the run lists. Only a run that continues another has any: the opener is the earliest.
 */
function earlierMessages(runId: string): SQL {
  const message = alias(runs, "message");
  return inArray(
    runReads.runId,
    db
      .select({ id: runs.id })
      .from(message)
      .innerJoin(runs, runsOfConversation(message.conversationId))
      .where(
        and(
          eq(message.id, runId),
          sql`(${runs.startedAt}, ${runs.id}) < (${message.startedAt}, ${message.id})`,
        ),
      ),
  );
}

/**
 * Who a run is for — the recipients of its read state and of every notification
 * about it (`notifyRunFinished`, and the agent's own `notify` tool,
 * `createAgentMessageNotifications`). `null` when the run does not exist in
 * `scope`, otherwise the run and its recipients, possibly none:
 *  - the member or end-user who launched it;
 *  - an actor-less run (owner-less org / system schedule) → the org's owners
 *    and admins. An actor-less run is readable only with `runs:read-all` (RBAC
 *    spec §3.4), which is why those are its recipients, and it bounds the row
 *    count.
 *
 * A null join (shadow package already gone) is not ephemeral. An ephemeral,
 * chat-launched or child run and a chat message have the same recipients: what it skips is the
 * automatic fan-out (`recordRunFinished`), not a message its agent chose to send.
 *
 * Bounded race: a member removed between this read and the insert gets a row
 * they can no longer see (org context refuses a non-member), reaped with the
 * org. Re-validating at insert time would narrow the window, not close it.
 */
export async function resolveRunRecipients(
  scope: SpaceScope,
  runId: string,
  executor: DbOrTx = db,
): Promise<{
  run: {
    id: string;
    packageId: string | null;
    agentName: string | null;
    status: RunStatus;
    error: string | null;
    modelError: RunModelError | null;
    ephemeral: boolean;
    launchedByChat: boolean;
    childOfRun: boolean;
    /** Whom its question waits for, when it ended on one. */
    awaits: ExpectedAnswerer | null;
  };
  recipients: Actor[];
} | null> {
  const [row] = await executor
    .select({
      userId: runs.userId,
      endUserId: runs.endUserId,
      packageId: runs.packageId,
      agentName: runs.agentName,
      status: runs.status,
      error: runs.error,
      modelErrorCategory: runs.modelErrorCategory,
      modelErrorStatus: runs.modelErrorStatus,
      modelErrorMessage: runs.modelErrorMessage,
      packageEphemeral: packages.ephemeral,
      awaits: askingColumns.awaits,
      originChatSessionId: runs.originChatSessionId,
      originRunId: runs.originRunId,
      rootRunId: runs.rootRunId,
    })
    .from(runs)
    .leftJoin(packages, eq(packages.id, runs.packageId))
    .where(
      scopedWhere(runs, {
        orgId: scope.orgId,
        spaceId: scope.spaceId,
        extra: [eq(runs.id, runId)],
      }),
    )
    .limit(1);
  if (!row) return null;
  const run = {
    id: runId,
    packageId: row.packageId,
    agentName: row.agentName,
    status: row.status,
    error: row.error,
    modelError: runModelErrorWire({
      terminalError: row.error,
      category: row.modelErrorCategory,
      status: row.modelErrorStatus,
      message: row.modelErrorMessage,
    }),
    ephemeral: row.packageEphemeral === true,
    launchedByChat: row.originChatSessionId !== null,
    childOfRun: row.originRunId !== null && row.rootRunId !== null,
    awaits: row.status === "input_required" ? row.awaits : null,
  };
  if (row.userId) return { run, recipients: [{ type: "user", id: row.userId }] };
  if (row.endUserId) return { run, recipients: [{ type: "end_user", id: row.endUserId }] };
  const admins = await executor
    .select({ userId: organizationMembers.userId })
    .from(organizationMembers)
    .where(
      and(
        eq(organizationMembers.orgId, scope.orgId),
        inArray(organizationMembers.role, [...ORG_ROLES_WITH_FULL_ACCESS]),
      ),
    );
  return { run, recipients: admins.map((m) => ({ type: "user", id: m.userId })) };
}

/**
 * Record a freshly finished run: unread for each recipient, and notified when
 * the run needs attention (`notifyRunFinished` decides). Every writer of a
 * terminal run calls it on the transaction that writes the terminal status
 * (`finalizeRun`, `createFailedRun`): a client that sees the run finished finds
 * its read state, so opening it marks it read. The primary key makes a re-fire
 * a no-op: only the recipients it is new for are notified.
 *
 * An ephemeral run records nothing: its result is already in front of the
 * caller, so it is neither unread nor announced. Neither does a run a
 * conversation launched, whatever its agent: the conversation shows its
 * result, live in the turn that waits for it or as the notice the chat posts
 * when it finishes with no turn generating, and is itself unread then. Nor
 * does a child of a run tree: its end is told to its parent, and the end of the
 * tree's root is what the person is told; its parent deleted, it is told as any other. A run launched through the MCP server
 * from a run has no root: it is recorded. A message of a conversation is read
 * there: its close never calls this.
 *
 * A run that ended on a question (`questions`) tells the one person it waits for
 * (`awaits`), an ephemeral run's too: nothing goes on without them.
 *
 * The messages before it are read all the same: whoever continued them has seen them, in the chat
 * too. Not for a child, which its parent continued.
 *
 * Best-effort: it runs in a transaction of its own (a savepoint inside the
 * caller's), and a failure is logged, never thrown — it costs a missing unread
 * dot and bell entry, never the run's terminal status.
 */
export async function recordRunFinished(
  scope: SpaceScope,
  runId: string,
  executor: DbOrTx = db,
  questions: readonly AskedQuestion[] = [],
): Promise<void> {
  await executor
    .transaction((tx) => writeRunFinished(scope, runId, questions, tx))
    .catch((err) => {
      logger.error("run read-state fan-out failed", { runId, err: getErrorMessage(err) });
    });
}

async function writeRunFinished(
  scope: SpaceScope,
  runId: string,
  questions: readonly AskedQuestion[],
  executor: Tx,
): Promise<void> {
  const target = await resolveRunRecipients(scope, runId, executor);
  if (!target || target.recipients.length === 0) return;
  if (target.run.childOfRun) return;
  const [held, reads] = unreadToRead(executor, scope, target.recipients, earlierMessages(runId));
  await executor.with(held, reads).select({ count: count() }).from(reads);
  const { awaits } = target.run;
  // The person the run acts for, then: its one recipient.
  if (awaits === "user" || awaits === "end_user") {
    await notifyRunAsked(scope, target.run, target.recipients[0]!, questions, executor);
  }
  if (target.run.ephemeral || target.run.launchedByChat) return;
  const recorded = await executor
    .insert(runReads)
    .values(
      target.recipients.map((r) => ({
        runId,
        orgId: scope.orgId,
        spaceId: scope.spaceId,
        recipientType: r.type,
        recipientId: r.id,
      })),
    )
    .onConflictDoNothing()
    .returning({ type: runReads.recipientType, id: runReads.recipientId });
  await notifyRunFinished(scope, target.run, recorded, executor);
}

/**
 * Correlated predicate over `runs`: the run is unread by `actor`. The
 * recipient is matched on the polymorphic `(type, id)` tuple, so a dashboard
 * user and an end-user never see each other's read state. A read with no actor
 * (system, sidecar) is constant `false`: read state belongs to a recipient.
 */
export function unreadRunCondition(actor: Actor | null): SQL<boolean> {
  if (!actor) return sql<boolean>`false`;
  return sql<boolean>`exists (
    select 1 from ${runReads}
    where ${runReads.runId} = ${runs.id}
      and ${recipientFilter(actor)}
      and ${runReads.readAt} is null
  )`;
}

/**
 * The CTEs that read what `which` keeps of the unread runs of `actors`, locked in one order first:
 * two messages that finish together write the same rows, and never deadlock.
 */
function unreadToRead(executor: DbOrTx, scope: SpaceScope, actors: readonly Actor[], which?: SQL) {
  const held = executor.$with("held").as(
    executor
      .select({
        runId: runReads.runId,
        recipientType: runReads.recipientType,
        recipientId: runReads.recipientId,
      })
      .from(runReads)
      .where(
        scopedWhere(runReads, {
          ...scope,
          extra: [or(...actors.map(recipientFilter)), isNull(runReads.readAt), which],
        }),
      )
      .orderBy(runReads.runId, runReads.recipientType, runReads.recipientId)
      .for("update"),
  );
  const reads = executor.$with("read_runs").as(
    executor
      .update(runReads)
      .set({ readAt: sql`now()` })
      .from(held)
      .where(
        and(
          eq(runReads.runId, held.runId),
          eq(runReads.recipientType, held.recipientType),
          eq(runReads.recipientId, held.recipientId),
        ),
      )
      .returning({ runId: runReads.runId }),
  );
  return [held, reads] as const;
}

/**
 * With `runId`, that run, the messages before it, and the notice of that run alone. Without, every
 * run, and the notices of those this statement sees, read already or not: a run that fails meanwhile
 * takes over its agent's unread notice, which then stays unread with it. The reader's chat list is
 * told when the last message of an agent conversation of theirs is read.
 */
async function acknowledgeRuns(scope: SpaceScope, actor: Actor, runId?: string): Promise<number> {
  const which = runId ? or(eq(runReads.runId, runId), earlierMessages(runId)) : undefined;
  const [held, reads] = unreadToRead(db, scope, [actor], which);
  const notices = db.$with("read_notices").as(
    db
      .update(notifications)
      .set({ readAt: sql`now()` })
      .where(
        scopedWhere(notifications, {
          ...scope,
          extra: [
            actorMatch(actor, {
              typeCol: notifications.recipientType,
              idCol: notifications.recipientId,
            }),
            eq(notifications.type, "run_failed"),
            isNull(notifications.readAt),
            runId
              ? eq(notifications.runId, runId)
              : inArray(
                  notifications.runId,
                  db
                    .select({ runId: runReads.runId })
                    .from(runReads)
                    .where(scopedWhere(runReads, { ...scope, extra: [recipientFilter(actor)] })),
                ),
          ],
        }),
      ),
  );
  const [row] = await db
    .with(held, reads, notices)
    .select({ count: count(), conversationId: min(chatSessions.id) })
    .from(reads)
    .leftJoin(
      chatSessions,
      and(
        eq(chatSessions.headRunId, reads.runId),
        eq(chatSessions.orgId, scope.orgId),
        eq(chatSessions.userId, actor.id),
        isNotNull(chatSessions.exchangeId),
      ),
    );
  // One signal, whatever the number read from: any of them has the whole list read again.
  if (row!.conversationId !== null) {
    notifySessionUpdate(row!.conversationId, scope.orgId, actor.id);
  }
  return row!.count;
}

export async function markRunRead(scope: SpaceScope, runId: string, actor: Actor): Promise<void> {
  await acknowledgeRuns(scope, actor, runId);
}

/** The number of previously unread runs in this space for this actor. */
export function markAllRunsRead(scope: SpaceScope, actor: Actor): Promise<number> {
  return acknowledgeRuns(scope, actor);
}

/** Fold `(packageId, count)` rows into a map; a row with no package is dropped. */
export function countsByPackage(
  rows: readonly { packageId: string | null; count: number }[],
): Map<string, number> {
  return new Map(
    rows.flatMap(({ packageId, count: value }) => (packageId ? [[packageId, value]] : [])),
  );
}

/**
 * Unread runs per agent for the caller across the spaces of `grants`, in one
 * statement — the agent index's `unread_count`. Each space counts the runs its
 * own grant reads (`runReadCondition`), so the count spans the runs
 * `GET /api/runs?unread=true` lists there, never one the caller can no longer
 * open.
 */
export async function getUnreadRunCountsByAgent(
  orgId: string,
  grants: readonly SpaceGrant[],
  actor: Actor,
): Promise<Map<string, number>> {
  if (grants.length === 0) return new Map();
  const rows = await db
    .select({ packageId: runs.packageId, count: count() })
    .from(runReads)
    .innerJoin(runs, eq(runs.id, runReads.runId))
    .where(
      and(
        eq(runReads.orgId, orgId),
        // Implied by `runReadCondition`, stated on `run_reads` for `idx_run_reads_unread`.
        inArray(
          runReads.spaceId,
          grants.map((g) => g.spaceId),
        ),
        recipientFilter(actor),
        isNull(runReads.readAt),
        runReadCondition(grants, actor),
      ),
    )
    .groupBy(runs.packageId);
  return countsByPackage(rows);
}
