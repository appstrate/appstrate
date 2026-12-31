// SPDX-License-Identifier: Apache-2.0

import type { AgentListItem, EnrichedRun } from "@appstrate/shared-types";
import type { RecordedMessageFile } from "@appstrate/core/agent-message";
import type { QuestionOutcome } from "@appstrate/core/question";
import { extractFileIds, strippedDataUriName } from "@appstrate/core/file-uri";
import { asRecord } from "@appstrate/core/safe-json";
import { agentAnswerText, type UserPart } from "@appstrate/ui/transcript/rows";

export interface RunSaid {
  /** The person's words; `null` for none. */
  text: string | null;
  /** They were kept until the end of their retention, and no longer are. */
  expired: boolean;
  /** What came with them, as the run recorded it. */
  files: readonly RecordedMessageFile[];
}

/** The files of one field of a run's input, or those it was given for context. */
export interface FieldFiles {
  field: string;
  ids: string[];
  /** The names of those sent inside the input itself, which are not stored: there is none to open. */
  inlineNames: string[];
}

/** The files `run` was given in its input, by field, then for context. */
function fieldFiles(run: Pick<EnrichedRun, "input" | "context_files">): FieldFiles[] {
  const input = asRecord(run.input);
  // A parameter may bear that name too.
  const context_files = [input.context_files, run.context_files].flat();
  return Object.entries({ ...input, context_files }).flatMap(([field, value]) => {
    const ids = extractFileIds(value);
    const inlineNames = [value]
      .flat()
      .flatMap((item) => (typeof item === "string" && strippedDataUriName(item)) || []);
    if (ids.length + inlineNames.length === 0) return [];
    return [{ field, ids, inlineNames }];
  });
}

/** What a row of the exchange leaves out, unlike a run read by itself. */
type Unread = Partial<Pick<EnrichedRun, "message" | "message_withheld">>;

/**
 * Whether the person's side of `run` is to say something, before it is read: as its row tells, else as
 * its agent takes a message, when a list already read knows it. An inline run opens on its prompt.
 */
export function takesWords(
  run: Pick<EnrichedRun, "package_ephemeral"> & Unread,
  agent: Pick<AgentListItem, "message"> | undefined,
): boolean {
  if (run.package_ephemeral || run.message_withheld) return true;
  return run.message === undefined ? agent?.message !== null : run.message !== null;
}

/**
 * What a person said to launch `run`, its detail (`GET /api/runs/{id}`): its message, else an inline
 * run's prompt. `null` when they said nothing: its input is parameters.
 */
export function runSaid(run: EnrichedRun): RunSaid | null {
  if (run.message) {
    const { text, files } = run.message;
    return { text: text.trim() ? text : null, expired: false, files };
  }
  if (!run.package_ephemeral) return null;
  const text = run.inline_prompt || null;
  return { text, expired: !text, files: [] };
}

/**
 * What opens `run` on the person's side: the `reply` it opens on, what they `said`, and the files they
 * gave apart from its message (`fields`), which a run launched with parameters alone leaves among
 * them. A chat message says it in its transcript.
 */
export function runOpening(run: EnrichedRun, answer: QuestionOutcome | undefined) {
  // Its message is what was said.
  const reply = answer && !("in_message" in answer) ? answer : undefined;
  if (run.message_session_id !== null) return { reply, said: null, fields: [] };
  // An inline run that answers keeps the prompt of the one that asked, which nobody said again.
  const said = reply && !run.message ? null : runSaid(run);
  const written = said || run.previous_response_id !== null || run.agent_conversation_id;
  return { reply, said, fields: written && !reply ? fieldFiles(run) : [] };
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
