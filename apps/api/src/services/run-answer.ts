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
  inArray,
  isNull,
  notExists,
  notInArray,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "@appstrate/db/client";
import { runs } from "@appstrate/db/schema";
import { actorFilter, actorFromIds, actorOwns, type Actor } from "../lib/actor.ts";
import { runNamed, type DbOrTx, type Tx } from "../lib/db-helpers.ts";
import { ApiError, conflict, notFound } from "../lib/errors.ts";
import type { SpaceScope } from "../lib/scope.ts";
import { actorRunSpaces } from "../lib/space-lookup.ts";
import { isChatMessage, notChatMessage } from "./chat-messages/is-chat-message.ts";
import { readQuestionNotice } from "./state/notifications.ts";

/**
 * Whom a run that asked waits for: the person or the end-user it acts for, the exchange of the run
 * that launched it, the conversation that did, or, for a message, its own conversation.
 */
export type ExpectedAnswerer = "message" | "run" | "chat" | "user" | "end_user";

/** What of a run that asked says whom it waits for. */
export interface AskingRun {
  userId: string | null;
  endUserId: string | null;
  messageSessionId: string | null;
  originChatSessionId: string | null;
  /** The run that launched it; `null` for none, or one that was deleted. */
  originRunId: string | null;
  rootRunId: string | null;
  /** The exchange of `originRunId`. */
  parentExchange: string | null;
}

/** Who launches the run that would continue it. */
export interface Continuer {
  actor: Actor | null;
  /** The run the launch comes from, which the server alone establishes; `null` for none. */
  from: { exchange: string; messageSessionId: string | null } | null;
}

/** `null`: nobody. A child whose parent was deleted waits for its own person. */
export function expectedAnswerer(run: Omit<AskingRun, "parentExchange">): ExpectedAnswerer | null {
  if (isChatMessage(run)) return "message";
  if (run.originRunId !== null && run.rootRunId !== null) return "run";
  if (run.originChatSessionId !== null) return "chat";
  if (run.userId !== null) return "user";
  return run.endUserId !== null ? "end_user" : null;
}

/** Whether `by` may answer `run`, once its door found that it may continue that run at all. */
export function mayAnswer(run: AskingRun, { actor, from }: Continuer): boolean {
  switch (expectedAnswerer(run)) {
    // By themselves, or by a message of theirs: no other run answers in their place.
    case "user":
    case "end_user":
      return actorOwns(actor, run) && (from === null || isChatMessage(from));
    case "chat":
      return actorOwns(actor, run) && from?.messageSessionId === run.originChatSessionId;
    case "run":
      return run.parentExchange !== null && from?.exchange === run.parentExchange;
    // A message is answered by the next one of its conversation (`chat-messages/claim.ts`).
    case "message":
    case null:
      return false;
  }
}

/** Who continues a run that asked, as its door knows them. */
export interface AnswerDoor {
  actor: Actor | null;
  /** The run the launch comes from: its dispatch, or the parent in a tree; never a request field. */
  runId: string | null;
  /** The runs that gave the same answer before and are done again: a replay, another version. */
  again?: SQL;
  /** A run that continues it and did not succeed is no answer: the application sends it again. */
  resends?: boolean | undefined;
}

/** What of a run is read to judge whether it waits, and for whom. */
export const askingColumns = {
  id: runs.id,
  status: runs.status,
  userId: runs.userId,
  endUserId: runs.endUserId,
  messageSessionId: runs.messageSessionId,
  originChatSessionId: runs.originChatSessionId,
  originRunId: runs.originRunId,
  rootRunId: runs.rootRunId,
};
type AskingRow = Pick<typeof runs.$inferSelect, keyof typeof askingColumns>;

/** {@link mayAnswer} on stored runs. */
export async function mayAnswerRun(
  executor: DbOrTx,
  orgId: string,
  run: Omit<AskingRow, "status">,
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
  return mayAnswer(
    { ...run, parentExchange: launcher(run.originRunId)?.exchange ?? null },
    {
      actor,
      // Deleted, or of another organization: a run all the same, and no message of a conversation.
      from:
        runId === null ? null : (launcher(runId) ?? { exchange: runId, messageSessionId: null }),
    },
  );
}

/** The runs that continue `run`: that there is one is what "answered" means. */
const continuing = (orgId: string, run: Pick<AskingRow, "id">) =>
  and(eq(runs.previousRunId, run.id), eq(runs.orgId, orgId));

/**
 * Whether a run continues `run`, and whom it waits for now: `null` once it is settled, or when its
 * person is gone or lost the right to run agents there.
 */
export async function answerState(
  { orgId, spaceId }: SpaceScope,
  run: AskingRow,
): Promise<{ answered: boolean; awaiting: ExpectedAnswerer | null }> {
  if (run.status !== "input_required") return { answered: false, awaiting: null };
  const person = actorFromIds(run.userId, run.endUserId);
  const [continued, reached] = await Promise.all([
    db.$count(runs, continuing(orgId, run)),
    person && actorRunSpaces(person, orgId, [spaceId]),
  ]);
  const answered = continued > 0;
  const waits = !answered && reached?.has(spaceId);
  return { answered, awaiting: waits ? expectedAnswerer(run) : null };
}

const answering = alias(runs, "answering");

/**
 * {@link answerState} as a condition on `runs`: those of `spaceIds` that wait for `actor`, the
 * person or the end-user they act for. `test/integration/services/awaiting-answer.test.ts` holds the
 * two together.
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
    notChatMessage(),
    or(isNull(runs.rootRunId), isNull(runs.originRunId)),
    isNull(runs.originChatSessionId),
    notExists(
      db
        .select({ one: sql`1` })
        .from(answering)
        .where(and(eq(answering.previousRunId, runs.id), eq(answering.orgId, runs.orgId))),
    ),
  )!;
}

export const alreadyAnswered = (runId: string, answeredByRunId: string) =>
  conflict("run_already_answered", `Run '${runId}' was answered already, by '${answeredByRunId}'`, {
    answered_by_run_id: answeredByRunId,
  });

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
        continuing(orgId, run),
        door.resends ? notInArray(runs.status, ["failed", "timeout", "cancelled"]) : undefined,
      ),
    )
    .orderBy(desc(sql`coalesce(${again}, false)`), asc(runs.startedAt), asc(runs.id))
    .limit(1);
  if (answered?.again) return undefined;
  if (!(await mayAnswerRun(executor, orgId, run, door))) {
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
    : alreadyAnswered(run.id, answered.id);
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
