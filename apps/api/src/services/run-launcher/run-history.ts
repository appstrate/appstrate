// SPDX-License-Identifier: Apache-2.0

/** What the loop of a run that continues another starts from: the transcripts of its turns. */

import { readKnownContext } from "@appstrate/afps-runtime/bundle";
import { platformToolName } from "@appstrate/core/integration";
import type { TranscriptEntry } from "@appstrate/core/transcript";
import { resolveSummaryCheckpoint, type PiRunnerOptions } from "@appstrate/runner-pi";
import type { OrgScope } from "../../lib/scope.ts";
import { opensTurn, type ConversationTurn, type RunContinuation } from "../run-continuation.ts";
import { recordedOutcome } from "../run-question.ts";
import { listConversationEntries } from "../state/transcript.ts";
import type { PlatformPromptFacts } from "./prompt-builder.ts";
import type { AppstrateRunPlan } from "./types.ts";

/**
 * What a run holds of its conversation at most, in stored bytes: more than any model's window. A
 * conversation only grows past it when no summary of it could be made.
 */
const HISTORY_MIB = 16;
const HISTORY_BYTE_LIMIT = HISTORY_MIB * 1024 * 1024;

/** The run fails rather than start from less than the conversation it continues. */
class ConversationUnreadableError extends Error {
  override name = "ConversationUnreadableError";
}

/** A turn deleted or purged since the launch checked it. */
const transcriptGone = (runId: string) =>
  new ConversationUnreadableError(
    `The conversation this run continues can no longer be read: run '${runId}' has no transcript ` +
      "left. Launch without `previous_response_id`, or continue an earlier run.",
  );

const conversationTooLong = () =>
  new ConversationUnreadableError(
    `The conversation this run continues holds more than ${HISTORY_MIB} MiB that no summary ` +
      "replaces, more than a model can read. Continue an earlier run of it, or start a new " +
      "conversation: launch without `previous_response_id`.",
  );

/**
 * What the run starts from, oldest first: the turns' entries from the first one the newest summary
 * kept, or all of them without a summary, then those its launch opened its own transcript on. A
 * turn older than the summary may be gone.
 */
async function readConversationEntries(
  scope: OrgScope,
  runId: string,
  { turns }: RunContinuation,
): Promise<TranscriptEntry[]> {
  const runIds = turns.map((turn) => turn.runId);
  const { entries, complete } = await listConversationEntries(
    scope,
    { runIds: [...runIds, runId] },
    HISTORY_BYTE_LIMIT,
  );
  if (!complete) throw conversationTooLong();
  const opened = new Set(entries.flatMap((entry) => (opensTurn(entry) ? [entry.turn_id] : [])));
  const summarized = resolveSummaryCheckpoint(entries) !== undefined;
  const first = summarized ? runIds.indexOf(entries[0]!.turn_id) + 1 : 0;
  const gone = runIds.slice(first).find((turn) => !opened.has(turn));
  if (gone) throw transcriptGone(gone);
  return entries;
}

/** How `turn` ended, when it did not succeed. */
function unfinished({ status, abandoned }: ConversationTurn) {
  if (abandoned) return undefined;
  return status === "cancelled" || status === "failed" || status === "timeout" ? status : undefined;
}

/**
 * The history `continuation` gives the run `runId` on `model`, and what its message has to say of it. A
 * turn's reasoning goes back to the model that wrote it alone, under the connection it was served
 * by: a provider refuses another account's. An alias hides what serves it, so it is given none.
 */
export async function loadRunHistory(
  scope: OrgScope,
  runId: string,
  continuation: RunContinuation,
  model: AppstrateRunPlan["llmConfig"],
): Promise<{
  history: NonNullable<PiRunnerOptions["history"]>;
  continues: NonNullable<PlatformPromptFacts["continues"]>;
}> {
  const { turns } = continuation;
  const entries = await readConversationEntries(scope, runId, continuation);
  const sameModel = new Set(
    turns
      .filter(
        ({ modelId, modelCredentialId }) =>
          !model.aliased &&
          modelId === model.aliasId &&
          modelCredentialId === (model.credentialId ?? null),
      )
      .map((turn) => turn.runId),
  );
  const responses = entries.filter(
    (entry) => entry.turn_id === runId && entry.kind === "message" && entry.role === "tool",
  );
  const outcomes = responses.flatMap((entry) => recordedOutcome(entry) ?? []);
  const [outcome] = outcomes;
  const previousEnd = unfinished(turns.at(-1)!);
  return {
    history: {
      entries,
      host: {
        byRunningModel: (entry) => entry.model === model.modelId && sameModel.has(entry.turn_id),
      },
    },
    continues: {
      known: readKnownContext(entries, platformToolName("pin")),
      ...(previousEnd ? { previousEnd } : {}),
      ...(responses.length > outcomes.length ? { results: true } : {}),
      ...(outcome ? { question: "in_message" in outcome ? "in_message" : "answered" } : {}),
    },
  };
}
