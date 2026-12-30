// SPDX-License-Identifier: Apache-2.0

/**
 * The exchanges held with runs (`previous_response_id`): the runs of one, and who may go on with it by
 * messages. A chat session is another thing (`own-conversation.ts`), though its messages, for the one
 * reader of them, continue one another as any run does.
 */

import { and, eq, isNull, or, sql, type SQL } from "drizzle-orm";
import type { Actor } from "@appstrate/connect";
import { packages, runs } from "@appstrate/db/schema";
import type { EnrichedRun } from "@appstrate/shared-types";
import { actorOwns } from "./actor.ts";

/** The runs of the exchange that the run `id` opened: the opener, which names none, and all that name it. */
export function runsOfConversation(id: string): SQL {
  return or(and(eq(runs.id, id), isNull(runs.conversationId)), eq(runs.conversationId, id))!;
}

/**
 * What of a run says who may go on with its exchange by messages, named as a read gives it, for a
 * select on `runs` that joins `packages`.
 */
export const messagedRunColumns = {
  message_field: runs.messageField,
  packageId: runs.packageId,
  package_ephemeral: sql<boolean>`coalesce(${packages.ephemeral}, false)`,
  runOrigin: runs.runOrigin,
  client_tools: runs.clientTools,
  of_assistant: runs.ofAssistant,
  root_run_id: runs.rootRunId,
  origin_chat_session_id: runs.originChatSessionId,
  message_session_id: runs.messageSessionId,
  userId: runs.userId,
  endUserId: runs.endUserId,
};
type MessagedRun = Pick<EnrichedRun, keyof typeof messagedRunColumns>;

/** Whether `actor` may go on with the exchange of `run` by messages, as far as the run says. */
export function takesMessages<R extends MessagedRun>(
  actor: Actor | null,
  run: R,
): run is R & { message_field: string; packageId: string } {
  return (
    run.message_field !== null &&
    run.packageId !== null &&
    !run.package_ephemeral &&
    run.runOrigin !== "remote" &&
    run.client_tools === null &&
    !run.of_assistant &&
    run.root_run_id === null &&
    run.origin_chat_session_id === null &&
    run.message_session_id === null &&
    actorOwns(actor, run)
  );
}
