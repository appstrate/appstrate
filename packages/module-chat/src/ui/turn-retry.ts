// SPDX-License-Identifier: Apache-2.0

/**
 * Retrying a send the server refused. Pure, no React.
 *
 * The server stores a message only when it answers `202`. A send answered by any other status was
 * never stored: it is sent again as it was. A send whose answer never came (`status` 0) may or may
 * not be stored: its stored entry is looked for before it is sent again, or given back.
 */

import { sanitizeFilename } from "@appstrate/core/naming";
import { questionOutcome, type QuestionAnswer } from "@appstrate/core/question";
import { asRecordOrNull } from "@appstrate/core/safe-json";
import type { UserPart } from "@appstrate/ui/transcript/rows";
import { draftOf } from "./message-queue.ts";

/** The refusal a send ends with when no answer reached the page. */
export const LOST_ANSWER = { status: 0 } as const;

/** The send's answer was lost: the server may hold the message. */
export function answerWasLost(refusal: unknown): boolean {
  return asRecordOrNull(refusal)?.status === 0;
}

interface Said {
  text: string;
  files: readonly { name: string }[];
}

/** The same for all that says the same: the server names an upload its own way. */
export const wordsOf = ({ text, files }: Said) =>
  JSON.stringify([text, ...files.map(({ name }) => sanitizeFilename(name))]);

/** The person's own words in the answers to a question; "" for none. */
export function ownWords(answers: readonly QuestionAnswer[]): string {
  return answers.flatMap(({ text }) => text?.trim() || []).join("\n\n");
}

/** The answers `parts` give: a message to an agent, or the response to the assistant's own question. */
const answersIn = (parts: readonly unknown[]) =>
  parts.flatMap((part) => {
    const { reply, response } = asRecordOrNull(part) ?? {};
    const outcome = questionOutcome(reply ?? response);
    return outcome && "answers" in outcome ? [outcome.answers] : [];
  })[0];

/** What the person says in `parts`: their own words alone in an answer. */
export const saidIn = (parts: readonly UserPart[]): ReturnType<typeof draftOf> => {
  const answers = answersIn(parts);
  return answers ? { text: ownWords(answers), files: [] } : draftOf(parts);
};

/**
 * The id of the first of `entries` after the entry `after` ("0": any) that says `said`: this very
 * text, with these files. `null` when none.
 */
export function storedEntryOf(
  entries: readonly unknown[],
  said: Said,
  after: string,
): string | null {
  const words = wordsOf(said);
  for (const entry of entries) {
    const record = asRecordOrNull(entry);
    if (record?.kind !== "message") continue;
    if (typeof record.id !== "string" || Number(record.id) <= Number(after)) continue;
    const parts = Array.isArray(record.parts) ? record.parts : [];
    if (record.role !== "user" && !answersIn(parts)) continue;
    if (wordsOf(saidIn(parts)) === words) return record.id;
  }
  return null;
}
