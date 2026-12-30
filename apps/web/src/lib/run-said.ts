// SPDX-License-Identifier: Apache-2.0

import type { EnrichedRun } from "@appstrate/shared-types";
import type { QuestionOutcome } from "@appstrate/core/question";
import { isFileUri, strippedDataUriName } from "@appstrate/core/file-uri";
import { asRecord } from "@appstrate/core/safe-json";
import { agentAnswerText, type UserPart } from "@appstrate/ui/transcript/rows";

export type RunSaid = {
  /** The person's words; `null` for none. */
  text: string | null;
  /** They were kept until the end of their retention, and no longer are. */
  expired: boolean;
  /** The names of the files sent inside the input itself, which are not stored: there is none to open. */
  inlineFileNames: string[];
};

const listed = (value: unknown): unknown[] => (Array.isArray(value) ? value : [value]);

const inlineFileName = (value: unknown) =>
  typeof value === "string" ? strippedDataUriName(value) : null;

/** A value as a person reads it: a list of plain values one per line, any other structure as JSON. */
function valueText(value: unknown): string | null {
  const items = listed(value ?? "").filter((item) => !isFileUri(item) && !inlineFileName(item));
  const text = items.some((item) => typeof item === "object")
    ? JSON.stringify(value, null, 2)
    : items.join("\n");
  return text.trim() ? text : null;
}

/** Whether a launch of `run` is told something: its agent names a field for it, or it is a prompt. */
export const takesWords = (run: Pick<EnrichedRun, "message_field" | "package_ephemeral">) =>
  run.message_field !== null || run.package_ephemeral;

/**
 * What a person said to launch `run`, its detail (`GET /api/runs/{id}`): an inline run's prompt, or
 * the value of its message field, when the reader is served it. `null` when they said nothing, as to
 * a task agent: its input is values (`PersonSide`).
 */
export function runSaid(run: EnrichedRun): RunSaid | null {
  if (!takesWords(run)) return null;
  const input = asRecord(run.input);
  const inlineFileNames = Object.values(input)
    .flatMap(listed)
    .flatMap((value) => inlineFileName(value) ?? []);
  if (run.package_ephemeral) {
    const text = run.inline_prompt || null;
    return { text, expired: !text, inlineFileNames };
  }
  return { text: valueText(input[run.message_field!]), expired: false, inlineFileNames };
}

/**
 * What opens `run` on the person's side: the `reply` it opens on, and what else they `said`. A chat
 * message says it in its transcript.
 */
export function runOpening(run: EnrichedRun, answer: QuestionOutcome | undefined) {
  // Its message is what was said.
  const reply = answer && !("in_message" in answer) ? answer : undefined;
  // An inline run that answers keeps the prompt of the one that asked, which nobody said again.
  const silent = run.message_session_id !== null || (reply && run.package_ephemeral);
  return { reply, said: silent ? null : runSaid(run) };
}

/** What a copy of the person's side holds, as in the chat; `sent`: the parts of a chat message. */
export function runOpeningText(
  run: EnrichedRun,
  sent: readonly UserPart[] | undefined,
  answer: QuestionOutcome | undefined,
): string {
  const { reply, said } = runOpening(run, answer);
  const texts = (sent ?? []).map((part) => {
    if (part.type === "text") return part.content;
    return part.type === "agent_answer" ? agentAnswerText(part) : "";
  });
  return [reply && agentAnswerText({ reply }), ...texts, said?.text].filter(Boolean).join("\n\n");
}
