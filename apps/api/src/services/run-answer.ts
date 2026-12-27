// SPDX-License-Identifier: Apache-2.0

/**
 * Who answers the question a run asked, and that it is answered once. A run that asked ends
 * `input_required` and waits until another run continues it, whatever that one brings (a reply, or
 * an ordinary input), or until it is abandoned. "Answered" is recorded nowhere: it is that a run
 * continues it.
 *
 * Every door that continues a run comes through {@link assertAwaits}, once before the launch is
 * prepared and once under the lock ({@link settleAskingRun}) in the transaction that settles it.
 */

import {
  and,
  asc,
  desc,
  eq,
  exists,
  inArray,
  not,
  notInArray,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";
import { db } from "@appstrate/db/client";
import { runs } from "@appstrate/db/schema";
import { actorFilter, actorFromIds, actorOwns, type Actor } from "../lib/actor.ts";
import { runNamed, type DbOrTx, type Tx } from "../lib/db-helpers.ts";
import { ApiError, conflict, notFound } from "../lib/errors.ts";
import type { OrgScope, SpaceScope } from "../lib/scope.ts";
import { actorRunSpaces } from "../lib/space-lookup.ts";
import { isChatMessage } from "./chat-messages/is-chat-message.ts";
import { openingAnswer, recordedOutcome } from "./run-question.ts";
import { readQuestionNotice } from "./state/notifications.ts";

/**
 * Whom a run that asked waits for: the person or the end-user it acts for, the exchange of the run
 * that launched it, the conversation that did, or, for a message, its own conversation.
 */
export type ExpectedAnswerer = "message" | "run" | "chat" | "user" | "end_user";

/** `null`: nobody. A child whose parent was deleted waits for its own person. */
const awaits = sql<ExpectedAnswerer | null>`CASE
  WHEN ${runs.messageSessionId} IS NOT NULL THEN 'message'
  WHEN ${runs.originRunId} IS NOT NULL AND ${runs.rootRunId} IS NOT NULL THEN 'run'
  WHEN ${runs.originChatSessionId} IS NOT NULL THEN 'chat'
  WHEN ${runs.userId} IS NOT NULL THEN 'user'
  WHEN ${runs.endUserId} IS NOT NULL THEN 'end_user'
END`;

/** What of a run is read to judge whether it waits, and for whom. */
export const askingColumns = {
  id: runs.id,
  status: runs.status,
  awaits,
  userId: runs.userId,
  endUserId: runs.endUserId,
  messageSessionId: runs.messageSessionId,
  originChatSessionId: runs.originChatSessionId,
  originRunId: runs.originRunId,
};
type AskingRow = Pick<typeof runs.$inferSelect, Exclude<keyof typeof askingColumns, "awaits">> & {
  awaits: ExpectedAnswerer | null;
};

/** Who continues a run that asked, as its door knows them. */
export interface AnswerDoor {
  actor: Actor | null;
  /** The run the launch comes from: its dispatch, or the parent in a tree; never a request field. */
  runId: string | null;
  /**
   * The runs that gave the same answer before and are done again: the one a rerun replays, another
   * version of a message that answers its own assistant.
   */
  again?: SQL | undefined;
  /**
   * A run that continues it, did not succeed and leads nowhere settles nothing: the application sends
   * its answer again, the same one ({@link assertSameAnswer}).
   */
  resends?: boolean | undefined;
}

/** Whether `door` may answer `run`, once it found that it may continue that run at all. */
export async function mayAnswer(
  executor: DbOrTx,
  orgId: string,
  run: AskingRow,
  { actor, runId }: Pick<AnswerDoor, "actor" | "runId">,
): Promise<boolean> {
  const ids = [run.originRunId, runId].filter((id) => id !== null);
  const launchers =
    ids.length > 0
      ? await executor
          .select({
            id: runs.id,
            exchange: sql<string>`coalesce(${runs.conversationId}, ${runs.id})`,
            messageSessionId: runs.messageSessionId,
          })
          .from(runs)
          .where(and(inArray(runs.id, ids), eq(runs.orgId, orgId)))
      : [];
  const launcher = (id: string | null) => launchers.find((row) => row.id === id);
  // Deleted, or of another organization: a run all the same, and no message of a conversation.
  const from =
    runId === null ? null : (launcher(runId) ?? { exchange: runId, messageSessionId: null });
  switch (run.awaits) {
    // By themselves, or by a message of theirs: no other run answers in their place.
    case "user":
    case "end_user":
      return actorOwns(actor, run) && (from === null || isChatMessage(from));
    case "chat":
      return actorOwns(actor, run) && from?.messageSessionId === run.originChatSessionId;
    case "run": {
      const parent = launcher(run.originRunId);
      return parent !== undefined && from?.exchange === parent.exchange;
    }
    // A message is answered by the next one of its conversation (`chat-messages/claim.ts`).
    case "message":
    case null:
      return false;
  }
}

/**
 * Whom `run` waits for now: `null` once it is settled (`answered`: `readAnsweringRuns` holds it), or
 * when its person is gone or lost the right to run agents there.
 */
export async function awaitedAnswerer(
  { orgId, spaceId }: SpaceScope,
  run: AskingRow & { answered: boolean },
): Promise<ExpectedAnswerer | null> {
  if (run.status !== "input_required" || run.answered) return null;
  const person = actorFromIds(run.userId, run.endUserId);
  const reached = person && (await actorRunSpaces(person, orgId, [spaceId]));
  return reached?.has(spaceId) ? run.awaits : null;
}

const answering = alias(runs, "answering");

/** A run continues the one at hand, whatever became of it. */
export const isContinued = () =>
  exists(
    db
      .select({ one: sql`1` })
      .from(answering)
      .where(and(eq(answering.previousRunId, runs.id), eq(answering.orgId, runs.orgId))),
  );

/**
 * {@link awaitedAnswerer} as a condition on `runs`: those of `spaceIds` that wait for `actor`, the
 * person or the end-user they act for.
 */
export async function awaitsAnswerOf(
  actor: Actor | null,
  orgId: string,
  spaceIds: readonly string[],
): Promise<SQL> {
  const reached = actor && (await actorRunSpaces(actor, orgId, spaceIds));
  if (!reached?.size) return sql`false`;
  return and(
    eq(runs.status, "input_required"),
    inArray(runs.spaceId, [...reached]),
    actorFilter(actor!, runs),
    inArray(awaits, ["user", "end_user"]),
    not(isContinued()),
  )!;
}

export const notAwaitingAnswer = (run: Pick<AskingRow, "id" | "status">) =>
  conflict("run_not_awaiting_answer", `Run '${run.id}' waits for no answer (${run.status})`);

/** Throws unless `run` waits for an answer that `door` may bring. */
export async function assertAwaits(...asked: Parameters<typeof answerRefusal>): Promise<void> {
  const refusal = await answerRefusal(...asked);
  if (refusal) throw refusal;
}

/** Why `door` may not answer `run`, if it may not. */
export async function answerRefusal(
  executor: DbOrTx,
  orgId: string,
  run: AskingRow,
  door: AnswerDoor,
): Promise<ApiError | undefined> {
  if (run.status !== "input_required") return notAwaitingAnswer(run);
  const again = door.again ?? sql`false`;
  const [answered] = await executor
    .select({
      id: runs.id,
      messageSessionId: runs.messageSessionId,
      again: sql<boolean>`coalesce(${again}, false)`,
    })
    .from(runs)
    .where(
      and(
        eq(runs.previousRunId, run.id),
        eq(runs.orgId, orgId),
        door.resends
          ? or(notInArray(runs.status, ["failed", "timeout", "cancelled"]), isContinued())
          : undefined,
      ),
    )
    .orderBy(desc(sql`coalesce(${again}, false)`), asc(runs.startedAt), asc(runs.id))
    .limit(1);
  if (answered?.again) return undefined;
  if (!(await mayAnswer(executor, orgId, run, door))) {
    return new ApiError({
      status: 403,
      code: "run_answer_not_yours",
      title: "Forbidden",
      detail:
        `Run '${run.id}' asked a question that is not yours to answer: the person it was launched ` +
        "for answers it themselves, or the run or the conversation that launched it",
    });
  }
  if (!answered) return undefined;
  return isChatMessage(answered)
    ? conflict("run_already_answered", `Run '${run.id}' was answered already, in a conversation`)
    : answeredBy(run.id, answered.id);
}

const answeredBy = (runId: string, by: string) =>
  conflict(
    "run_already_answered",
    `Run '${runId}' was answered already, by '${by}': continue that one instead, with its id in ` +
      "`previous_response_id`",
    { answered_by_run_id: by },
  );

/**
 * Refuse, once a run that asked is held, an answer sent again that is not the one given first: a
 * failure does not take an answer back. `sent` is what this one opens on and the message it brings.
 */
export async function assertSameAnswer(
  tx: Tx,
  scope: OrgScope,
  runId: string,
  sent: { entries: readonly TranscriptEntryBody[]; input: unknown },
): Promise<void> {
  const [first] = await tx
    .select({ id: runs.id, input: runs.input })
    .from(runs)
    .where(and(eq(runs.previousRunId, runId), eq(runs.orgId, scope.orgId)))
    .orderBy(asc(runs.startedAt), asc(runs.id))
    .limit(1);
  if (!first) return;
  const given = await openingAnswer(scope, first.id, tx);
  const answer = sent.entries.map(recordedOutcome).find((outcome) => outcome !== undefined);
  const inMessage = answer !== undefined && "in_message" in answer;
  const same =
    Bun.deepEquals(given, answer) && (!inMessage || Bun.deepEquals(first.input, sent.input));
  if (!same) throw answeredBy(runId, first.id);
}

/**
 * Hold a run that asked until `tx` ends, which answers or abandons it, or refuse. Whoever comes
 * second waits here, then finds what the first one did. "No key update": the run that continues it
 * holds it "for key share" by its foreign key, and so does a claim that comes after this one.
 * The notice of its question is read with it: every way to settle a run comes through here.
 *
 * Its place among the locks: `docs/architecture/ASSISTANT.md` § "Lock order".
 */
export async function settleAskingRun(
  tx: Tx,
  scope: SpaceScope,
  runId: string,
  door: AnswerDoor,
): Promise<void> {
  // Alone in its statement: what follows must see what the wait for the lock let through.
  const [run] = await tx
    .select(askingColumns)
    .from(runs)
    .where(runNamed(scope, runId))
    .for("no key update");
  if (!run) throw notFound("Run not found");
  await assertAwaits(tx, scope.orgId, run, door);
  await readQuestionNotice(tx, runId);
}
