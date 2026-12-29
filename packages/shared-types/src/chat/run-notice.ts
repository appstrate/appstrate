// SPDX-License-Identifier: Apache-2.0

/**
 * What a conversation is told with no turn to answer it, in the `turn_end` step closing the notice's
 * own turn: a run that finished after the turn that launched it (`run_notice`), or the person's
 * answer to a proposed change of settings (`proposal_notice`). Stored as facts, never as a sentence:
 * the thread words it in the reader's language (`ui/run-notice.tsx`). The next turn's replay words a
 * run's in English for the model ({@link runNoticeModelText}); a change of settings is told by that
 * turn's own opening.
 */

import { z } from "zod";
import { fileUri } from "@appstrate/core/file-uri";

/** What a file its agent left unnamed is called. */
export const UNNAMED_FILE = "file";

/** Why the platform opened no message. */
const NO_MESSAGE_REASONS = [
  "author_left",
  "chat_not_allowed",
  "no_model",
  "usage_refused",
  "integration_unavailable",
  "too_many",
] as const;

const noMessageShape = {
  /** Absent: nothing refused a message (the person stopped the last one, or none came in time). */
  reason: z.enum(NO_MESSAGE_REASONS).optional().catch(undefined),
  /** The integration `integration_unavailable` is about, when the refusal named one. */
  integration: z.string().optional().catch(undefined),
};

export const runNoticeSchema = z.object({
  runId: z.string().min(1),
  /** The run's space, which its page and its files are read in. */
  spaceId: z.string().min(1),
  /** The agent's package; `null` for a run without one. */
  packageId: z.string().nullable(),
  /** The run's terminal status. */
  status: z.string(),
  files: z.array(z.object({ id: z.string().min(1), name: z.string(), size: z.number() })),
  ...noMessageShape,
});
export type RunNotice = z.infer<typeof runNoticeSchema>;

export const proposalNoticeSchema = z.object({
  /** The proposals the person answered, that no message was opened on. */
  proposal_ids: z.array(z.string().min(1)).min(1),
  ...noMessageShape,
});
export type ProposalNotice = z.infer<typeof proposalNoticeSchema>;

/** Why no message was opened on what a notice tells. */
export type NoMessageReason = Pick<ProposalNotice, "reason" | "integration">;

/** Display ceiling for a file name the model reads in a notice. */
const NOTICE_NAME_MAX_CHARS = 80;

/**
 * An agent-chosen file name, safe inside the text the model reads.
 *
 * The name is UNTRUSTED: a sub-agent processing injected third-party content picks it, and
 * `sanitizeFilename` only strips path separators and control characters, so arbitrary prose
 * survives. The replay hands the notice back as an assistant message, where an unquoted name
 * would read as the assistant's own earlier statement: prompt injection with its authority.
 *
 * Two defences: a hard length cap and a code span. Backticks are stripped rather than escaped: a
 * name is a label here, not markup, and stripping cannot be undone by nesting.
 */
function quotedName(name: string): string {
  const flattened = name.replace(/[`\r\n]+/g, " ").trim();
  const clipped =
    flattened.length > NOTICE_NAME_MAX_CHARS
      ? `${flattened.slice(0, NOTICE_NAME_MAX_CHARS - 1)}…`
      : flattened;
  return `\`${clipped || UNNAMED_FILE}\``;
}

/** The notice as the model reads it on the next turn. */
export function runNoticeModelText(notice: RunNotice): string {
  const ended = `Run \`${notice.runId}\` finished (${notice.status}) after the turn that launched it ended.`;
  if (notice.files.length === 0) return ended;
  const lines = notice.files.map(
    (file) => `- ${quotedName(file.name)} (${file.size} bytes) — \`${fileUri(file.id)}\``,
  );
  return `${ended} Files it published:\n\n${lines.join("\n")}`;
}
