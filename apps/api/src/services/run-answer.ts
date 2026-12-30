// SPDX-License-Identifier: Apache-2.0

/**
 * Who answers the question a run asked, and that it is answered once. A run that asked ends
 * `input_required` and waits until another run continues it, by a reply, a message or, inline, its
 * prompt, or until it is abandoned. "Answered" is recorded nowhere: it is that a run continues it.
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
import type { RecordedMessage } from "@appstrate/core/agent-message";
import { fileUri, parseFileUri } from "@appstrate/core/file-uri";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";
import { db } from "@appstrate/db/client";
import { toPgSafe } from "@appstrate/db/pg-safe";
import { files, runs } from "@appstrate/db/schema";
import { actorFilter, actorFromIds, actorOwns, type Actor } from "../lib/actor.ts";
import { runNamed, type DbOrTx, type Tx } from "../lib/db-helpers.ts";
import { ApiError, conflict, notFound } from "../lib/errors.ts";
import type { OrgScope, SpaceScope } from "../lib/scope.ts";
import { actorRunSpaces } from "../lib/space-lookup.ts";
import { isChatMessage } from "./chat-messages/is-chat-message.ts";
import type { PendingUploadMaterialization } from "./files.ts";
import { openingResponses, recordedOutcome } from "./run-opening.ts";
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
   * The runs that answered before and are done again: the one a rerun replays, whose answer it gives
   * ({@link assertSameRequest}), another version of a message that answers its own assistant.
   */
  again?: SQL | undefined;
  /**
   * A run that continues it, did not succeed and leads nowhere settles nothing: the application sends
   * its request again, the same one ({@link assertSameRequest}).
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
            exchange: sql<string>`coalesce(${runs.exchangeId}, ${runs.id})`,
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

/** All that a launch which answers a run brings. */
interface SentAnswer {
  message?: RecordedMessage | null;
  input: Record<string, unknown> | null;
  /** The responses to the calls that run handed over, the one to its question among them. */
  openingEntries?: readonly TranscriptEntryBody[] | undefined;
  /** The uploads its message names, not stored yet. */
  pendingFiles?: readonly PendingUploadMaterialization[] | undefined;
}

/**
 * Refuse, once a run that asked is held, a request that comes again and is not the first one: a
 * failure takes back neither the answer nor what came with it. Two are the same when they give the
 * same responses, the same message and the same parameters, whatever the options. A file is its name
 * and its content: one sent again is stored under another address. Gone, it is its address.
 */
export async function assertSameRequest(
  tx: Tx,
  scope: OrgScope,
  runId: string,
  { message = null, input, openingEntries = [], pendingFiles = [] }: SentAnswer,
): Promise<void> {
  const [first] = await tx
    .select({ id: runs.id, message: runs.message, input: runs.input })
    .from(runs)
    .where(and(eq(runs.previousRunId, runId), eq(runs.orgId, scope.orgId)))
    .orderBy(asc(runs.startedAt), asc(runs.id))
    .limit(1);
  if (!first) return;
  const contents = new Map(pendingFiles.map(({ fileId, sha256 }) => [fileUri(fileId), sha256]));
  const stored = [message, first.message].flatMap((said) =>
    (said?.files ?? []).flatMap(({ uri }) => parseFileUri(uri) ?? []),
  );
  if (stored.length > 0) {
    const rows = await tx
      .select({ id: files.id, sha256: files.sha256 })
      .from(files)
      .where(and(inArray(files.id, stored), eq(files.orgId, scope.orgId)));
    for (const { id, sha256 } of rows) contents.set(fileUri(id), sha256);
  }
  const request = (
    entries: readonly TranscriptEntryBody[],
    said: RecordedMessage | null,
    parameters: unknown,
  ) => ({
    // An outcome, whatever the words it was given to the model in.
    responses: entries.map((entry) => recordedOutcome(entry) ?? entry),
    text: said?.text,
    files: said?.files.map(({ uri, name }) => ({ name, content: contents.get(uri) ?? uri })),
    parameters,
  });
  const responses = await openingResponses(scope, first.id, openingEntries.length, tx);
  // As stored, both.
  const same = Bun.deepEquals(
    request(responses, first.message, first.input),
    toPgSafe(request(openingEntries, message, input)),
  );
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
