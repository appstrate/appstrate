// SPDX-License-Identifier: Apache-2.0

/**
 * What becomes of a person's assistant, conversations and runs once they left the organization:
 * cancelled at once, erased with their personal space. Each kind of row and file, in each event:
 * `docs/architecture/ASSISTANT.md` § "When its owner leaves".
 */

import {
  and,
  asc,
  eq,
  inArray,
  isNotNull,
  isNull,
  like,
  notExists,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { db } from "@appstrate/db/client";
import {
  chatSessions,
  fileLinks,
  files,
  packages,
  runs,
  spaces,
  webhooks,
} from "@appstrate/db/schema";
import { getErrorMessage } from "@appstrate/core/errors";
import { INLINE_SHADOW_SCOPE } from "@appstrate/core/naming";
import { activeRunStatusValues, type RunStatus } from "@appstrate/core/run-status";
import type { Tx } from "../../lib/db-helpers.ts";
import { conflict } from "../../lib/errors.ts";
import { logger } from "../../lib/logger.ts";
import { chunks, inIds } from "../../lib/sql-lists.ts";
import { forgetLaunchers, releaseRunFiles } from "../chat-messages/delete.ts";
import { detachOrDeleteContainedFiles, protectingLink } from "../files.ts";
import { isInlineShadowPackageId } from "../inline-shadow-package.ts";
import { packageStorageDeletionJobs } from "../package-storage-deletion.ts";
import { cancelRun } from "../run-cancel.ts";
import { runWorkspaceDeletionJobs } from "../run-workspace-storage.ts";
import { enqueueStorageDeletion } from "../storage-deletion.ts";

const ACTIVE: readonly RunStatus[] = activeRunStatusValues;
const OWNER_LEFT = "Cancelled: the person it ran for left the organization";
const REASON = "assistant_erased";

/** The inline runs of a space, whatever launched them. */
const inlineIn = (spaceId: string | typeof spaces.id) =>
  and(eq(runs.spaceId, spaceId), like(runs.packageId, `@${INLINE_SHADOW_SCOPE}/%`))!;

/**
 * Cancel what still runs for people who left: their messages, what their conversations launched, the
 * runs of their assistant, the inline runs of their personal space. Of `member` alone right after
 * their exit; the hourly sweep passes none and takes up an exit cut short, or a launch that crossed
 * it. A run that cannot be cancelled is logged and left to the next pass.
 */
export async function cancelRunsOfDeparted(member?: {
  orgId: string;
  userId: string;
}): Promise<void> {
  const left = await db
    .select({ id: runs.id })
    .from(runs)
    .innerJoin(spaces, and(eq(spaces.orgId, runs.orgId), eq(spaces.ownerUserId, runs.userId)))
    .where(
      and(
        isNotNull(spaces.orphanedAt),
        inArray(runs.status, [...activeRunStatusValues]),
        or(
          isNotNull(runs.messageSessionId),
          isNotNull(runs.originChatSessionId),
          runs.ofAssistant,
          inlineIn(spaces.id),
        ),
        member && and(eq(runs.orgId, member.orgId), eq(runs.userId, member.userId)),
      ),
    );
  await Promise.all(
    left.map(({ id }) =>
      cancelRun(id, OWNER_LEFT).catch((error) => {
        logger.error("A run of someone who left could not be cancelled", {
          runId: id,
          error: getErrorMessage(error),
        });
      }),
    ),
  );
}

/** Whose data goes, and with which personal space. */
interface Departed {
  orgId: string;
  userId: string;
  spaceId: string;
}

const ofPerson = (orgId: string, userId: string) =>
  and(eq(chatSessions.orgId, orgId), eq(chatSessions.userId, userId))!;

/** An array, so that an OR of this and of other columns reads the index of each. */
const isMessageOf = (tx: Tx, orgId: string, userId: string) =>
  sql`${runs.messageSessionId} = ANY(ARRAY(${tx
    .select({ id: chatSessions.id })
    .from(chatSessions)
    .where(ofPerson(orgId, userId))}))`;

/**
 * The person's messages, then their conversations: no other message starts there, and no entry is
 * stored, until `tx` ends. The caller holds what comes before them in the one lock order of a
 * message's writers (`docs/architecture/ASSISTANT.md` § "Lock order"): the admission of runs, the
 * assistant's package, the organization's row.
 *
 * @throws 409 `space_has_active_runs` when a message was claimed between the two: its row comes
 *   before the conversation's, so nothing is waited for here.
 */
export async function lockConversationsOf(tx: Tx, orgId: string, userId: string): Promise<void> {
  const messages = () =>
    tx
      .select({ id: runs.id })
      .from(runs)
      .where(isMessageOf(tx, orgId, userId))
      .orderBy(asc(runs.id));
  const held = new Set((await messages().for("update")).map(({ id }) => id));
  await tx
    .select({ id: chatSessions.id })
    .from(chatSessions)
    .where(ofPerson(orgId, userId))
    .orderBy(asc(chatSessions.id))
    .for("update");
  if ((await messages()).some(({ id }) => !held.has(id))) throw stillRunning();
}

const stillRunning = () =>
  conflict(
    "space_has_active_runs",
    "A run of this person's assistant is still in progress. Cancel it or wait for it to finish.",
  );

/**
 * The messages of the person's conversations, the other runs of their assistants, and every inline
 * run of the personal space: once a conversation is deleted, nothing says which of them quote it.
 */
const runsToErase = (tx: Tx, { orgId, userId, spaceId }: Departed) =>
  tx
    .select({ id: runs.id, status: runs.status })
    .from(runs)
    .where(
      and(
        eq(runs.orgId, orgId),
        or(
          isMessageOf(tx, orgId, userId),
          and(eq(runs.userId, userId), runs.ofAssistant),
          inlineIn(spaceId),
        ),
      ),
    )
    .orderBy(asc(runs.id));

/** What an erasure removed, for the audit. */
export interface ErasedAssistant {
  conversations: number;
  runs: number;
}

/**
 * Erase the assistant, the conversations and the runs of someone who left, in the transaction that
 * converts or deletes their personal space, once it holds {@link lockConversationsOf} and the
 * space's row. The spend stays: a ledger row outlives the run and the conversation it names.
 *
 * @throws 409 `space_has_active_runs` while one of these runs is in progress.
 */
export async function eraseAssistant(tx: Tx, departed: Departed): Promise<ErasedAssistant> {
  const { orgId, userId, spaceId } = departed;
  const erased = await runsToErase(tx, departed);
  if (erased.some((run) => ACTIVE.includes(run.status))) throw stillRunning();
  const runIds = erased.map((run) => run.id);
  await eraseRuns(tx, orgId, runIds);

  const conversations = await eraseConversations(tx, ofPerson(orgId, userId));

  const [space] = await tx
    .select({ assistantPackageId: spaces.assistantPackageId })
    .from(spaces)
    .where(eq(spaces.id, spaceId));
  if (space?.assistantPackageId) await erasePackage(tx, orgId, space.assistantPackageId);
  return { conversations, runs: runIds.length };
}

/**
 * Delete the conversations `which` names, with their entries, their messages and their files.
 * Returns how many.
 */
export async function eraseConversations(tx: Tx, which: SQL): Promise<number> {
  const holding = await tx
    .selectDistinct({ chatSessionId: chatSessions.id, orgId: chatSessions.orgId })
    .from(chatSessions)
    .innerJoin(files, eq(files.chatSessionId, chatSessions.id))
    .where(which);
  for (const container of holding) await detachOrDeleteContainedFiles(container, tx);
  const erased = await tx.delete(chatSessions).where(which).returning({ id: chatSessions.id });
  return erased.length;
}

/** Delete `runIds` with their files, their workspaces and the inline agents only they ran. */
async function eraseRuns(tx: Tx, orgId: string, runIds: readonly string[]): Promise<void> {
  if (runIds.length === 0) return;
  await forgetLaunchers(tx, runIds);
  // Kept, once their conversation or run was deleted, for the runs that read them.
  const detached = await tx
    .selectDistinct({ id: files.id })
    .from(fileLinks)
    .innerJoin(files, eq(files.id, fileLinks.fileId))
    .innerJoin(runs, protectingLink)
    .where(
      and(inIds(fileLinks.consumerRunId, runIds), isNull(files.runId), isNull(files.chatSessionId)),
    );
  await releaseRunFiles(tx, orgId, runIds);
  for (const some of chunks(detached.map((row) => row.id))) {
    await detachOrDeleteContainedFiles({ detachedIds: some, orgId }, tx);
  }
  for (const some of chunks(runIds)) {
    await enqueueStorageDeletion(
      tx,
      some.flatMap((id) => runWorkspaceDeletionJobs(id, REASON)),
    );
  }
  const deleted = await tx
    .delete(runs)
    .where(inIds(runs.id, runIds))
    .returning({ packageId: runs.packageId });
  const shadows = new Set(
    deleted.flatMap(({ packageId }) => (isInlineShadowPackageId(packageId) ? [packageId!] : [])),
  );
  await tx.delete(packages).where(
    and(
      inIds(packages.id, [...shadows]),
      eq(packages.orgId, orgId),
      packages.ephemeral,
      notExists(
        tx
          .select({ one: sql`1` })
          .from(runs)
          .where(eq(runs.packageId, packages.id)),
      ),
    ),
  );
}

/**
 * Its versions, schedules, memory, settings and pins cascade. A webhook that named it has nothing
 * left to report: it is switched off.
 */
async function erasePackage(tx: Tx, orgId: string, packageId: string): Promise<void> {
  await tx
    .update(webhooks)
    .set({ enabled: false, updatedAt: new Date() })
    .where(and(eq(webhooks.orgId, orgId), eq(webhooks.packageId, packageId)));
  // Read before the delete: the versions' keys cascade with the row.
  const jobs = await packageStorageDeletionJobs(tx, orgId, packageId, REASON);
  await tx.delete(packages).where(and(eq(packages.id, packageId), eq(packages.orgId, orgId)));
  await enqueueStorageDeletion(tx, jobs);
}
