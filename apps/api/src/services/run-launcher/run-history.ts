// SPDX-License-Identifier: Apache-2.0

/** What the loop of a run that continues another starts from: the transcripts of its turns. */

import { readKnownContext } from "@appstrate/afps-runtime/bundle";
import { platformToolName } from "@appstrate/core/integration";
import type { TranscriptEntry } from "@appstrate/core/transcript";
import { resolveSummaryCheckpoint, type PiRunnerOptions } from "@appstrate/runner-pi";
import type { OrgScope } from "../../lib/scope.ts";
import type { ConversationTurn, RunContinuation } from "../run-continuation.ts";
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
      "left. Launch the agent without `previous_response_id`, or continue an earlier run.",
  );

const conversationTooLong = () =>
  new ConversationUnreadableError(
    `The conversation this run continues holds more than ${HISTORY_MIB} MiB that no summary ` +
      "replaces, more than a model can read. Continue an earlier run of it, or start a new " +
      "conversation: launch the agent without `previous_response_id`.",
  );

/**
 * What the run starts from, oldest first: the turns' entries from the first one the newest summary
 * kept, or all of them without a summary. A turn older than that may be gone.
 */
async function readTurns(
  scope: OrgScope,
  turns: RunContinuation["turns"],
): Promise<TranscriptEntry[]> {
  const runIds = turns.map(({ runId }) => runId);
  const { entries, complete } = await listConversationEntries(scope, runIds, HISTORY_BYTE_LIMIT);
  if (!complete) throw conversationTooLong();
  const tasks = new Set(
    entries.flatMap((entry) =>
      entry.kind === "message" && entry.role === "user" ? [entry.turn_id] : [],
    ),
  );
  const summarized = resolveSummaryCheckpoint(entries) !== undefined;
  const first = summarized ? runIds.indexOf(entries[0]!.turn_id) + 1 : 0;
  const gone = runIds.slice(first).find((runId) => !tasks.has(runId));
  if (gone) throw transcriptGone(gone);
  return entries;
}

/** How `turn` ended, when it did not succeed. */
function unfinished({ status }: ConversationTurn) {
  return status === "cancelled" || status === "failed" || status === "timeout" ? status : undefined;
}

/**
 * The history `continuation` gives a run on `model`, and what its message has to say of it. A
 * turn's reasoning goes back to the model that wrote it alone, under the connection it was served
 * by: a provider refuses another account's. An alias hides what serves it, so it is given none.
 */
export async function loadRunHistory(
  scope: OrgScope,
  { turns }: RunContinuation,
  model: AppstrateRunPlan["llmConfig"],
): Promise<{
  history: NonNullable<PiRunnerOptions["history"]>;
  continues: NonNullable<PlatformPromptFacts["continues"]>;
}> {
  const entries = await readTurns(scope, turns);
  const sameModel = new Set(
    turns
      .filter(
        ({ modelId, modelCredentialId }) =>
          !model.aliased &&
          modelId === model.aliasId &&
          modelCredentialId === (model.credentialId ?? null),
      )
      .map(({ runId }) => runId),
  );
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
    },
  };
}
