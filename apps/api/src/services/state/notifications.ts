// SPDX-License-Identifier: Apache-2.0

import {
  and,
  eq,
  exists,
  inArray,
  isNull,
  count,
  desc,
  not,
  notExists,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "@appstrate/db/client";
import { toPgSafe } from "@appstrate/db/pg-safe";
import type { AppearanceColor } from "@appstrate/core/appearance";
import type { AskedQuestion } from "@appstrate/core/question";
import type { RunStatus } from "@appstrate/core/run-status";
import { asRecord } from "@appstrate/core/safe-json";
import { readAgentAppearance } from "@appstrate/core/validation";
import {
  notificationTypeValues,
  notifications,
  packages,
  runAlertStatusValues,
  runs,
  spaces,
  type RunAlertStatus,
  type NotificationPayloads,
  type NotificationType,
} from "@appstrate/db/schema";
import { isUuid, scopedWhere, type DbOrTx } from "../../lib/db-helpers.ts";
import { inIds } from "../../lib/sql-lists.ts";
import { actorMatch, type Actor } from "../../lib/actor.ts";
import {
  getPackageDisplayName,
  getPackageIcon,
  notEphemeralFilter,
  orgOrSystemFilter,
} from "../../lib/package-helpers.ts";
import type { SpaceScope, SpacesScope } from "../../lib/scope.ts";
import { actorRunSpaces } from "../../lib/space-lookup.ts";
import { placedSql } from "../package-activation.ts";
import { listResponse } from "@appstrate/core/list-query";
import type { ListEnvelope, RunModelError } from "@appstrate/shared-types";

// --- Notifications ---
//
// Notifications live in their own per-recipient table (`notifications`),
// one row per recipient, with per-user read-state by construction.
// The recipient is a single polymorphic `(recipientType, recipientId)`
// tuple — the undistorted `Actor` shape. The caller's own rows are selected
// with the generic `actorMatch`, which matches both the type and the id, so
// correctness does not rest on the (unenforced) assumption that user ids and
// end-user ids never collide.

/** Match the caller's own notifications by their recipient tuple. */
function recipientFilter(actor: Actor): SQL {
  return actorMatch(actor, {
    typeCol: notifications.recipientType,
    idCol: notifications.recipientId,
  });
}

/** The package a notification is about, named and drawn as every package read does. */
interface NotificationSubject {
  packageId: string;
  type: "agent" | "integration";
  /** The live package's name; one the reader no longer resolves keeps the name stamped in the payload, else its id. */
  display_name: string;
  icon: string | null;
  /** An agent's chosen colour; an integration has none. */
  color: AppearanceColor | null;
}

/** What the `packageId` of each kind's payload names. */
const SUBJECT_TYPE: Record<NotificationType, NotificationSubject["type"]> = {
  run_failed: "agent",
  run_input_required: "agent",
  agent_message: "agent",
  credential_needs_reconnection: "integration",
  integration_tools_review: "integration",
  connection_scopes_requested: "integration",
  connection_requested: "integration",
};

/** Shape returned by every read of a notification. */
interface NotificationDto {
  id: string;
  /** The space it was written in: where its page and its run open. */
  spaceId: string;
  type: NotificationType;
  runId: string | null;
  payload: NotificationPayloads[NotificationType] | null;
  subject: NotificationSubject | null;
  read_at: string | null;
  createdAt: string;
}

/** The longest text of a run (its failure, its question) a notice carries, in characters. */
const RUN_TEXT_MAX = 300;

/** Cut on a code point, never through a surrogate pair. */
function cutRunText(text: string | null): string | null {
  return text && [...text.slice(0, RUN_TEXT_MAX * 2)].slice(0, RUN_TEXT_MAX).join("");
}

function needsAttention(status: RunStatus): status is RunAlertStatus {
  return (runAlertStatusValues as readonly RunStatus[]).includes(status);
}

/**
 * Notify a finished run's recipients when it needs attention — the bell
 * decides here, when the notification is written, never when it is read.
 * Called by `recordRunFinished` (`run-reads.ts`) with the recipients the run is
 * new for, so that a run counts once.
 *
 * The failures of one agent in one space hold one unread notice per recipient:
 * the next one makes it the notice of its own run and adds one to `failures`,
 * in the statement itself, so that two runs finishing together count two. Raw SQL
 * because Drizzle's `onConflictDoUpdate` takes no expression in its target.
 */
export async function notifyRunFinished(
  scope: SpaceScope,
  run: {
    id: string;
    packageId: string | null;
    agentName: string | null;
    status: RunStatus;
    error: string | null;
    modelError: RunModelError | null;
  },
  recipients: Actor[],
  executor: DbOrTx,
): Promise<void> {
  const { status } = run;
  if (!needsAttention(status) || recipients.length === 0) return;
  const now = new Date().toISOString();
  const payload: NotificationPayloads["run_failed"] = {
    packageId: run.packageId,
    agent_name: run.agentName,
    status,
    error: cutRunText(run.error),
    model_error: run.modelError && {
      ...run.modelError,
      message: cutRunText(run.modelError.message),
    },
    failures: 1,
    first_failed_at: now,
  };
  const rows = inLockOrder(recipients).map(
    (r) =>
      sql`(${scope.orgId}::uuid, ${scope.spaceId}, ${r.type}, ${r.id}, 'run_failed', ${run.id}, ${jsonbOf(payload)}, ${now}::timestamptz)`,
  );
  await executor.execute(sql`
    INSERT INTO ${notifications}
      (org_id, space_id, recipient_type, recipient_id, type, run_id, payload, created_at)
    VALUES ${sql.join(rows, sql`, `)}
    ON CONFLICT (recipient_type, recipient_id, space_id, (payload->>'packageId'))
      WHERE type = 'run_failed' AND read_at IS NULL AND payload->>'failures' IS NOT NULL
    DO UPDATE SET
      run_id     = EXCLUDED.run_id,
      created_at = EXCLUDED.created_at,
      payload    = EXCLUDED.payload || jsonb_build_object(
        'failures', (${notifications.payload}->>'failures')::int + 1,
        'first_failed_at', ${notifications.payload}->'first_failed_at'
      )`);
}

/** Tell `recipient` that a run waits for their answer, in the transaction that ends it. */
export async function notifyRunAsked(
  scope: SpaceScope,
  run: { id: string; packageId: string | null; agentName: string | null },
  recipient: Actor,
  questions: readonly AskedQuestion[],
  executor: DbOrTx,
): Promise<void> {
  const payload: NotificationPayloads["run_input_required"] = {
    packageId: run.packageId,
    agent_name: run.agentName,
    question: cutRunText(questions[0]?.question ?? null),
    questions_count: questions.length,
  };
  await executor
    .insert(notifications)
    .values({
      ...scope,
      recipientType: recipient.type,
      recipientId: recipient.id,
      type: "run_input_required",
      runId: run.id,
      payload: toPgSafe(payload),
    })
    .onConflictDoNothing();
}

/**
 * The question of `runId` was answered or abandoned: its notice stops asking, in the transaction
 * that settles it, which holds the run (`settleAskingRun`). Nothing else reads it while it waits.
 */
export async function readQuestionNotice(executor: DbOrTx, runId: string): Promise<void> {
  await executor
    .update(notifications)
    .set({ readAt: new Date() })
    .where(
      and(
        eq(notifications.runId, runId),
        eq(notifications.type, "run_input_required"),
        isNull(notifications.readAt),
      ),
    );
}

/**
 * Of `runIds`, whose messages this transaction deleted: the question of each one that waits again,
 * no run continuing it any more, asks again.
 */
export async function reopenQuestionNotices(
  executor: DbOrTx,
  runIds: readonly string[],
): Promise<void> {
  if (runIds.length === 0) return;
  const answering = alias(runs, "answering");
  const waiting = executor
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(
        inIds(runs.id, runIds),
        eq(runs.status, "input_required"),
        notExists(
          executor
            .select({ id: answering.id })
            .from(answering)
            .where(eq(answering.previousRunId, runs.id)),
        ),
      ),
    );
  await executor
    .update(notifications)
    .set({ readAt: null })
    .where(
      and(eq(notifications.type, "run_input_required"), inArray(notifications.runId, waiting)),
    );
}

/** One order for the statements that write several recipients' notices of one thing: two of them never deadlock. */
function inLockOrder(recipients: readonly Actor[]): Actor[] {
  return [...recipients].sort((a, b) => (a.id < b.id ? -1 : 1));
}

/** Read the notices `where` matches, several recipients' at once, in the order of {@link inLockOrder}. */
async function readInLockOrder(executor: DbOrTx, where: SQL): Promise<void> {
  const held = executor
    .select({ id: notifications.id })
    .from(notifications)
    .where(where)
    .orderBy(sql`${notifications.recipientId} COLLATE "C"`)
    .for("update");
  await executor
    .update(notifications)
    .set({ readAt: new Date() })
    .where(inArray(notifications.id, held));
}

const asUsers = (ids: readonly string[]) => ids.map((id): Actor => ({ type: "user", id }));

const jsonbOf = (payload: NotificationPayloads[NotificationType]): SQL =>
  sql`${JSON.stringify(toPgSafe(payload))}::jsonb`;

/**
 * Write the notification an agent sends from inside its run (`notify`, a tool
 * of `@appstrate/platform`), one row per recipient of the run
 * (`resolveRunRecipients`, the same people its read state and failure notice
 * go to).
 *
 * Each recipient receives at most one `agent_message` per run: the
 * `(run, recipient, type)` unique index makes a second call a no-op. Returns how
 * many rows were written; `0` means the run already sent its message. `recipients`
 * is not empty.
 */
export async function createAgentMessageNotifications(
  scope: SpaceScope,
  run: { id: string; packageId: string | null; agentName: string | null },
  recipients: Actor[],
  message: { title: string; message: string },
): Promise<number> {
  const payload: NotificationPayloads["agent_message"] = toPgSafe({
    packageId: run.packageId,
    agent_name: run.agentName,
    title: message.title,
    message: message.message,
  });
  const inserted = await db
    .insert(notifications)
    .values(
      inLockOrder(recipients).map((r) => ({
        orgId: scope.orgId,
        spaceId: scope.spaceId,
        recipientType: r.type,
        recipientId: r.id,
        type: "agent_message" as const,
        runId: run.id,
        payload,
      })),
    )
    .onConflictDoNothing()
    .returning({ id: notifications.id });
  return inserted.length;
}

interface UserNotices<K extends NotificationType> {
  orgId: string;
  spaceId: string;
  recipientUserIds: readonly string[];
  payload: NotificationPayloads[K];
}

/**
 * Asks each of `recipientUserIds` to review an integration's tools: whom, and whether to, is the
 * judgement of `services/integration-tool-review.ts`. A recipient whose notice is still unread has it
 * refreshed: moved to now, with the current list. Raw SQL for the expression in the conflict
 * target, as {@link notifyRunFinished}.
 */
export async function upsertToolReviewNotices(
  params: UserNotices<"integration_tools_review">,
): Promise<void> {
  if (params.recipientUserIds.length === 0) return;
  const rows = inLockOrder(asUsers(params.recipientUserIds)).map(
    (r) =>
      sql`(${params.orgId}::uuid, ${params.spaceId}, ${r.type}, ${r.id}, 'integration_tools_review', ${jsonbOf(params.payload)})`,
  );
  await db.execute(sql`
    INSERT INTO ${notifications} (org_id, space_id, recipient_type, recipient_id, type, payload)
    VALUES ${sql.join(rows, sql`, `)}
    ON CONFLICT (org_id, recipient_type, recipient_id, (payload->>'packageId'))
      WHERE type = 'integration_tools_review' AND read_at IS NULL
    DO UPDATE SET
      space_id   = EXCLUDED.space_id,
      created_at = EXCLUDED.created_at,
      payload    = EXCLUDED.payload`);
}

/**
 * Tells each of `recipientUserIds` about a connection request, in the transaction that holds it
 * (`services/connection-requests.ts`); a repeat of an unread notice is absorbed.
 */
export async function insertConnectionRequestNotices(
  params: UserNotices<"connection_requested">,
  executor: DbOrTx,
): Promise<void> {
  if (params.recipientUserIds.length === 0) return;
  await executor
    .insert(notifications)
    .values(
      inLockOrder(asUsers(params.recipientUserIds)).map((r) => ({
        orgId: params.orgId,
        spaceId: params.spaceId,
        recipientType: r.type,
        recipientId: r.id,
        type: "connection_requested" as const,
        payload: toPgSafe(params.payload),
      })),
    )
    .onConflictDoNothing();
}

/** The kinds a connection's owner is told about it. */
type ConnectionNoticeType = "credential_needs_reconnection" | "connection_scopes_requested";

/**
 * Tell a connection's owner about it: `credential_needs_reconnection` (it died; one announcement per
 * flip, no `runId`; model-provider credentials write no row here, who receives it is undecided
 * #1310) or `connection_scopes_requested` (a server asked for scopes it does not hold). A partial unique
 * index holds each to one unread notice per (recipient, connection); a repeat is absorbed.
 */
export async function createConnectionNotice<K extends ConnectionNoticeType>(
  type: K,
  params: {
    orgId: string;
    spaceId: string;
    recipient: Actor;
    /** `connection_id` is required here: the unique indexes and the settle functions match on it. */
    payload: NotificationPayloads[K] & { connection_id: string };
  },
): Promise<void> {
  await db
    .insert(notifications)
    .values({
      orgId: params.orgId,
      spaceId: params.spaceId,
      recipientType: params.recipient.type,
      recipientId: params.recipient.id,
      type,
      payload: toPgSafe(params.payload),
    })
    .onConflictDoNothing();
}

/**
 * Read the unread notices of a connection its owner no longer has to act on: its death once it is
 * reconnected, the scopes asked once a grant left it no demand, both once it is deleted.
 */
export async function settleConnectionNotices(
  executor: DbOrTx,
  orgId: string,
  connectionId: string,
  types: readonly ConnectionNoticeType[],
): Promise<void> {
  await executor
    .update(notifications)
    .set({ readAt: new Date() })
    .where(
      and(
        eq(notifications.orgId, orgId),
        inArray(notifications.type, [...types]),
        isNull(notifications.readAt),
        sql`${notifications.payload}->>'connection_id' = ${connectionId}`,
      ),
    );
}

/** An unread `integration_tools_review` notice, as a settlement read it before its judgement. */
export interface UnreadToolReview {
  id: string;
  orgId: string;
  packageId: string;
  /** As Postgres prints it: a `Date` drops the microseconds that tell a refresh apart. */
  createdAt: string;
}

const isUnreadToolReview = and(
  eq(notifications.type, "integration_tools_review"),
  isNull(notifications.readAt),
)!;

/** The reviews of an organization, of an integration, or of one in the other. */
export type ToolReviewScope =
  { orgId: string; packageId?: string } | { orgId?: string; packageId: string };

export async function listUnreadToolReviews(scope: ToolReviewScope): Promise<UnreadToolReview[]> {
  const packageId = sql<string>`${notifications.payload}->>'packageId'`;
  return db
    .select({
      id: notifications.id,
      orgId: notifications.orgId,
      packageId,
      createdAt: sql<string>`${notifications.createdAt}::text`,
    })
    .from(notifications)
    .where(
      and(
        isUnreadToolReview,
        scope.orgId === undefined ? undefined : eq(notifications.orgId, scope.orgId),
        scope.packageId === undefined ? undefined : eq(packageId, scope.packageId),
      ),
    );
}

/** Read `reviews`, except one a listing refreshed since: it asks for tools nobody judged. */
export async function readToolReviews(reviews: readonly UnreadToolReview[]): Promise<void> {
  const seen = reviews.map((r) => sql`(${r.id}::uuid, ${r.createdAt}::timestamptz)`);
  await readInLockOrder(
    db,
    and(
      isUnreadToolReview,
      sql`(${notifications.id}, ${notifications.createdAt}) IN (${sql.join(seen, sql`, `)})`,
    )!,
  );
}

/** Read every unread notice that names one of the deleted integrations: none asks for anything any more. */
export async function readDeletedIntegrationNotices(
  executor: DbOrTx,
  orgId: string,
  packageIds: string[],
): Promise<void> {
  await readInLockOrder(
    executor,
    and(
      eq(notifications.orgId, orgId),
      inArray(
        notifications.type,
        notificationTypeValues.filter((type) => SUBJECT_TYPE[type] === "integration"),
      ),
      isNull(notifications.readAt),
      inArray(sql`${notifications.payload}->>'packageId'`, packageIds),
    )!,
  );
}

/** The notices of the requests whose payload `key` is `value`, optionally one recipient's only. */
function connectionRequestNotices(
  orgId: string,
  match: { key: "request_id" | "scope_set_id"; value: string },
  userId?: string,
): SQL {
  return and(
    eq(notifications.orgId, orgId),
    eq(notifications.type, "connection_requested"),
    sql`${notifications.payload}->>${match.key} = ${match.value}`,
    userId === undefined
      ? undefined
      : and(eq(notifications.recipientType, "user"), eq(notifications.recipientId, userId)),
  )!;
}

/** Remove every notice of the requests whose payload `key` is `value` (a cancelled request, a deleted scope set), read or not. */
export async function deleteConnectionRequestNotices(
  executor: DbOrTx,
  orgId: string,
  match: { key: "request_id" | "scope_set_id"; value: string },
): Promise<void> {
  await executor.delete(notifications).where(connectionRequestNotices(orgId, match));
}

/** The recipient answered (declined, or connected what it asks): their notice of the request stops asking. */
export async function readConnectionRequestNotice(
  executor: DbOrTx,
  orgId: string,
  requestId: string,
  userId: string,
): Promise<void> {
  await executor
    .update(notifications)
    .set({ readAt: new Date() })
    .where(
      and(
        connectionRequestNotices(orgId, { key: "request_id", value: requestId }, userId),
        isNull(notifications.readAt),
      ),
    );
}

// --- The feed ---
//
// The bell: every notification of the caller, newest first. What reaches it was
// decided when it was written (`notifyRunFinished`, the agent's `notify`, a dead connection): a
// read narrows to some kinds only when its caller asks.

const notificationColumns = {
  id: notifications.id,
  spaceId: notifications.spaceId,
  type: notifications.type,
  runId: notifications.runId,
  payload: notifications.payload,
  readAt: notifications.readAt,
  createdAt: notifications.createdAt,
};

type NotificationRow = Pick<typeof notifications.$inferSelect, keyof typeof notificationColumns>;

/**
 * The rows as served, the packages they name read in one query: an agent, when a space of `reach`
 * holds it. An integration needs no such space: its notices go to who owns a connection to it, was
 * asked for one, or decides its tools, and each of them sees it elsewhere without a placement.
 */
async function toNotificationDtos(
  reach: SpacesScope,
  rows: readonly NotificationRow[],
): Promise<NotificationDto[]> {
  const packageIds = new Set(rows.flatMap((r) => r.payload?.packageId ?? []));
  const live = packageIds.size
    ? await db
        .select({ id: packages.id, type: packages.type, draftManifest: packages.draftManifest })
        .from(packages)
        .where(
          and(
            orgOrSystemFilter(reach.orgId),
            notEphemeralFilter(),
            inArray(packages.id, [...packageIds]),
            or(
              eq(packages.type, "integration"),
              exists(
                db
                  .select({ one: sql`1` })
                  .from(spaces)
                  .where(and(inArray(spaces.id, [...reach.spaceIds]), placedSql(spaces.id))),
              ),
            ),
          ),
        )
    : [];
  const packagesById = new Map(live.map((pkg) => [pkg.id, pkg]));
  return rows.map((r) => ({
    id: r.id,
    spaceId: r.spaceId,
    type: r.type,
    runId: r.runId,
    payload: r.payload ?? null,
    subject: toSubject(r, packagesById),
    read_at: r.readAt?.toISOString() ?? null,
    createdAt: r.createdAt.toISOString(),
  }));
}

function toSubject(
  { type: kind, payload }: NotificationRow,
  packagesById: ReadonlyMap<
    string,
    Pick<typeof packages.$inferSelect, "id" | "type" | "draftManifest">
  >,
): NotificationSubject | null {
  if (!payload?.packageId) return null;
  const { packageId } = payload;
  const type = SUBJECT_TYPE[kind];
  const pkg = packagesById.get(packageId);
  // An id freed by a deletion can name a package of another type since.
  if (pkg?.type !== type) {
    const stamped = "agent_name" in payload ? payload.agent_name : payload.integration_name;
    return { packageId, type, display_name: stamped ?? packageId, icon: null, color: null };
  }
  return {
    packageId,
    type,
    display_name: getPackageDisplayName(pkg),
    ...(type === "agent"
      ? readAgentAppearance(asRecord(pkg.draftManifest))
      : { icon: getPackageIcon(pkg), color: null }),
  };
}

/**
 * One notification of the caller in the spaces of `reach`; `null` when it is
 * unknown, another's or outside them (the route's 404).
 */
export async function getNotification(
  reach: SpacesScope,
  notificationId: string,
  actor: Actor,
): Promise<NotificationDto | null> {
  if (reach.spaceIds.length === 0 || !isUuid(notificationId)) return null;
  const [row] = await db
    .select(notificationColumns)
    .from(notifications)
    .where(feedWhere(reach, actor, [eq(notifications.id, notificationId)]))
    .limit(1);
  return row ? (await toNotificationDtos(reach, [row]))[0]! : null;
}

/**
 * The notices their reader does not read away: an unread question is one that waits, and it asks
 * until it is settled ({@link readQuestionNotice}). A reader who may no longer run agents in the
 * space can settle none, and reads theirs as any other.
 */
async function heldNotices(scope: SpaceScope, actor: Actor): Promise<SQL> {
  const settles = await actorRunSpaces(actor, scope.orgId, [scope.spaceId]);
  return settles.has(scope.spaceId) ? eq(notifications.type, "run_input_required") : sql`false`;
}

/**
 * Mark a single notification read. Idempotent for the recipient (already-read
 * → still `true`); returns `false` only when the notification does not exist or
 * does not belong to the caller, which the route maps to `404`. One of
 * {@link heldNotices} is the caller's too: `true`, and it stays as it is.
 *
 * Single atomic UPDATE … RETURNING: `COALESCE(read_at, now())` preserves the
 * original read timestamp on a re-ack and makes an already-read row still
 * match (so it returns → `true`), while the recipient filter excludes a
 * non-caller's / missing row (zero rows → `false` → 404).
 */
export async function markNotificationRead(
  scope: SpaceScope,
  notificationId: string,
  actor: Actor,
): Promise<boolean> {
  if (!isUuid(notificationId)) return false;
  const held = await heldNotices(scope, actor);
  const updated = await db
    .update(notifications)
    .set({
      readAt: sql`CASE WHEN ${held} THEN ${notifications.readAt} ELSE COALESCE(${notifications.readAt}, now()) END`,
    })
    .where(
      scopedWhere(notifications, {
        orgId: scope.orgId,
        spaceId: scope.spaceId,
        extra: [eq(notifications.id, notificationId), recipientFilter(actor)],
      }),
    )
    .returning({ id: notifications.id });
  return updated.length > 0;
}

/** How many it read: {@link heldNotices} are left unread. */
export async function markAllNotificationsRead(scope: SpaceScope, actor: Actor): Promise<number> {
  const held = await heldNotices(scope, actor);
  const updated = await db
    .update(notifications)
    .set({ readAt: sql`now()` })
    .where(
      scopedWhere(notifications, {
        orgId: scope.orgId,
        spaceId: scope.spaceId,
        extra: [recipientFilter(actor), isNull(notifications.readAt), not(held)],
      }),
    )
    .returning({ id: notifications.id });
  return updated.length;
}

/**
 * The caller's notifications in the spaces of `reach`. Every reader answers a
 * reach of no space before building it: an empty `IN ()` is no filter here.
 */
function feedWhere(reach: SpacesScope, actor: Actor, extra: SQL[] = []): SQL {
  return and(
    eq(notifications.orgId, reach.orgId),
    inArray(notifications.spaceId, [...reach.spaceIds]),
    recipientFilter(actor),
    ...extra,
  )!;
}

export async function getUnreadNotificationCount(
  reach: SpacesScope,
  actor: Actor,
): Promise<number> {
  if (reach.spaceIds.length === 0) return 0;
  const [row] = await db
    .select({ count: count() })
    .from(notifications)
    .where(feedWhere(reach, actor, [isNull(notifications.readAt)]));
  return row?.count ?? 0;
}

/**
 * Recipient-scoped notification feed over the spaces of `reach`, newest first,
 * keyset-paginated.
 *
 * Ordering is `(created_at DESC, id DESC)` — chronological, with `id` as the
 * unique tiebreak. The cursor (`startingAfter`) is a plain notification id;
 * its `(created_at, id)` coordinate is resolved by a scalar subquery so the
 * row-value comparison stays consistent with the ORDER BY. That keeps deep
 * pages a tight `idx_notifications_feed` range scan (no OFFSET count), and a
 * notification arriving mid-pagination never shifts rows past the cursor. When
 * the cursor's own unread notice is refreshed between two pages, it has moved to
 * now and the next page starts over from there, repeating rows already served. A
 * stale/unknown cursor resolves to NULL → empty page (the caller restarts from
 * the head).
 */
export async function listNotifications(
  reach: SpacesScope,
  actor: Actor,
  options: {
    unread?: boolean;
    types?: readonly NotificationType[];
    limit: number;
    startingAfter?: string;
  },
): Promise<ListEnvelope<NotificationDto>> {
  const { unread = false, types, limit, startingAfter } = options;
  const fetchLimit = limit + 1; // one extra row to detect hasMore

  // No space, or not an id at all (a cursor no row has, so the empty page a stale one gets).
  if (reach.spaceIds.length === 0 || (startingAfter && !isUuid(startingAfter))) {
    return listResponse([], { hasMore: false });
  }

  const extra: SQL[] = [];
  if (unread) extra.push(isNull(notifications.readAt));
  if (types) extra.push(inArray(notifications.type, [...types]));
  if (startingAfter) {
    // The cursor's (created_at, id) coordinate, looked up within the SAME
    // reach and recipient as the page: an unscoped lookup would be a weak
    // existence oracle for notification ids and let a foreign cursor borrow
    // another tenant's timestamp. Unknown, foreign or stale, it resolves to
    // NULL → the comparison is NULL → empty page.
    const cursor = db
      .select({ createdAt: notifications.createdAt })
      .from(notifications)
      .where(feedWhere(reach, actor, [eq(notifications.id, startingAfter)]));
    extra.push(
      sql`(${notifications.createdAt}, ${notifications.id}) < ((${cursor}), ${startingAfter})`,
    );
  }

  const rows = await db
    .select(notificationColumns)
    .from(notifications)
    .where(feedWhere(reach, actor, extra))
    .orderBy(desc(notifications.createdAt), desc(notifications.id))
    .limit(fetchLimit);

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;

  return listResponse(await toNotificationDtos(reach, page), { hasMore });
}
