// SPDX-License-Identifier: Apache-2.0

/**
 * What was said to a run, as each of its readers is given it: the message its row records, or, for a
 * message of a conversation with the assistant, the entry its author wrote.
 *
 * Reading a run is not reading its message: a schedule, an application or another agent may have
 * written it to an agent whose content the reader may not see. They are told that there is one, and
 * given nothing drawn from it. The history reported with a message is withheld from the message's
 * author too.
 */

import { and, eq, exists, inArray, sql, type SQL } from "drizzle-orm";
import { isBlankMessage, type RecordedMessage } from "@appstrate/core/agent-message";
import { extractFileIds, FILE_URI_PREFIX } from "@appstrate/core/file-uri";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";
import { db } from "@appstrate/db/client";
import { files, packages, runs } from "@appstrate/db/schema";
import type { RunWireDto } from "@appstrate/shared-types";
import { userEntryText } from "@appstrate/shared-types/chat/message-text";
import { actorFilter, actorOwns, type Actor } from "../../lib/actor.ts";
import { GENERIC_FILE } from "../../lib/generic-file.ts";
import { readsAgentContent, type SpaceGrant } from "../../lib/permissions.ts";
import { isChatMessage, type MaybeMessage } from "../chat-messages/is-chat-message.ts";
import { storedOpening } from "../run-opening.ts";

export type ReadMessage = Pick<RunWireDto, "message" | "message_withheld" | "reported_history">;

type MessagedRun = Pick<
  typeof runs.$inferSelect,
  "id" | "userId" | "endUserId" | "message" | "messageAuthored" | "reportedHistory"
>;

/** `readsAgent` holds for every reader of an inline run, whose definition is its caller's. */
const readsRunMessage = (
  run: Omit<MessagedRun, "message" | "reportedHistory">,
  actor: Actor | null,
  readsAgent: boolean,
): boolean => readsAgent || (run.messageAuthored === true && actorOwns(actor, run));

/** The name of an upload is its creator's alone (`getFileCapabilities`), and only its row says it is one. */
const withGenericFiles = ({ text, files }: RecordedMessage): RecordedMessage => ({
  text,
  files: files.map((file) => ({ ...file, name: GENERIC_FILE.name, mime_type: GENERIC_FILE.mime })),
});

/** `chatMessages`: those of the chat among the runs being read ({@link readChatMessages}). */
export function readRunMessage(
  run: MessagedRun & { hasReportedHistory: boolean },
  actor: Actor | null,
  readsAgent: boolean,
  chatMessages: ReadonlyMap<string, RecordedMessage>,
): ReadMessage {
  const reads = readsRunMessage(run, actor, readsAgent);
  const said = chatMessages.get(run.id) ?? (reads ? run.message : null);
  return {
    message: said && !actorOwns(actor, run) ? withGenericFiles(said) : said,
    // An application writes the history, never the person.
    message_withheld:
      (!reads && run.messageAuthored !== null) || (!readsAgent && run.hasReportedHistory),
    reported_history: readsAgent ? run.reportedHistory : null,
  };
}

/** Whether a row of `files` was sent with a message that {@link readsRunMessage} withholds. */
export function sentWithWithheldMessage(actor: Actor, grants: readonly SpaceGrant[]): SQL {
  const unread = grants.filter((grant) => !readsAgentContent(grant.permissions));
  if (unread.length === 0) return sql`false`;
  const uri = sql`${FILE_URI_PREFIX}::text || ${files.id}`;
  const withheld = db
    .select({ one: sql`1` })
    .from(runs)
    .leftJoin(packages, eq(packages.id, runs.packageId))
    .where(
      and(
        eq(runs.id, files.runId),
        sql`${runs.message} -> 'files' @> jsonb_build_array(jsonb_build_object('uri', ${uri}))`,
        sql`${packages.ephemeral} IS NOT TRUE`,
        sql`(${runs.messageAuthored} AND ${actorFilter(actor, runs)}) IS NOT TRUE`,
      ),
    );
  const spaceIds = unread.map((grant) => grant.spaceId);
  return and(inArray(files.spaceId, spaceIds), exists(withheld))!;
}

export interface GivenToRun<Input = unknown> {
  input: Input;
  message: Pick<RecordedMessage, "files"> | null;
  contextFiles: readonly string[] | null;
}

/** All that may name a file in what a run was given, in the order its launch places them. */
export const givenFileValues = <Input>({ input, message, contextFiles }: GivenToRun<Input>) => [
  input,
  ...(message?.files ?? []).map(({ uri }) => uri),
  ...(contextFiles ?? []),
];

/**
 * The stored files a run was given, those of a message withheld from `actor` left out. The text of
 * its message and the names of files give none.
 */
export function givenFileIds(
  run: GivenToRun & Parameters<typeof readsRunMessage>[0],
  actor: Actor | null,
  readsAgent: boolean,
): string[] {
  const message = readsRunMessage(run, actor, readsAgent) ? run.message : null;
  return extractFileIds(givenFileValues({ ...run, message }));
}

/**
 * What the person wrote in those of `rows` that are messages of the chat, by run; none for an answer
 * on a card, or for one that a connection resumed. Its author alone reads such a run.
 */
export async function readChatMessages(
  orgId: string,
  rows: readonly (MaybeMessage & { id: string })[],
): Promise<Map<string, RecordedMessage>> {
  const ids = rows.filter(isChatMessage).map((row) => row.id);
  if (ids.length === 0) return new Map();
  const read = await db
    .select({ id: runs.id, opening: storedOpening })
    .from(runs)
    .where(and(eq(runs.orgId, orgId), inArray(runs.id, ids)));
  return new Map(
    read.flatMap(({ id, opening }) => {
      const message = opening.next && messageOfEntry(opening.next);
      return message ? [[id, message] as const] : [];
    }),
  );
}

function messageOfEntry(entry: TranscriptEntryBody): RecordedMessage | null {
  if (entry.kind !== "message" || entry.role !== "user") return null;
  // Its text is the connection's card's.
  if (entry.parts.some((part) => part.type === "integration_resumed")) return null;
  const files = entry.parts
    .filter((part) => part.type === "file")
    .map(({ uri, name = uri, mime_type, size = 0 }) => ({ uri, name, mime_type, size }));
  const message = { text: userEntryText(entry.parts), files };
  return isBlankMessage(message) ? null : message;
}
