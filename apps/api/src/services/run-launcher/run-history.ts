// SPDX-License-Identifier: Apache-2.0

/** What the loop of a run that continues another starts from: the transcripts of its turns. */

import { readKnownContext } from "@appstrate/afps-runtime/bundle";
import { platformToolName } from "@appstrate/core/integration";
import type { TranscriptEntry } from "@appstrate/core/transcript";
import { resolveSummaryCheckpoint, type PiRunnerOptions } from "@appstrate/runner-pi";
import type { OrgScope } from "../../lib/scope.ts";
import type { ConversationTurn, RunContinuation } from "../run-continuation.ts";
import { listTranscriptEntries } from "../state/transcript.ts";
import type { PlatformPromptFacts } from "./prompt-builder.ts";
import type { AppstrateRunPlan } from "./types.ts";

const PAGE_SIZE = 500;

/** A turn deleted or purged since the launch checked it: the run fails rather than forget it. */
class ConversationUnreadableError extends Error {
  constructor(runId: string) {
    super(
      `The conversation this run continues can no longer be read: run '${runId}' has no transcript ` +
        "left. Launch the agent without `previous_response_id`, or continue an earlier run.",
    );
    this.name = "ConversationUnreadableError";
  }
}

async function readTurn(scope: OrgScope, runId: string): Promise<TranscriptEntry[]> {
  const entries: TranscriptEntry[] = [];
  for (let page: TranscriptEntry[]; ;) {
    page = await listTranscriptEntries(
      scope,
      { runId },
      { afterId: entries.length > 0 ? Number(entries.at(-1)!.id) : undefined, limit: PAGE_SIZE },
    );
    entries.push(...page);
    if (page.length < PAGE_SIZE) break;
  }
  if (!entries.some((entry) => entry.kind === "message" && entry.role === "user")) {
    throw new ConversationUnreadableError(runId);
  }
  return entries;
}

/** The turns' entries, oldest first, back to the one that holds what the newest summary kept. */
async function readTurns(scope: OrgScope, turns: RunContinuation["turns"]) {
  let entries: TranscriptEntry[] = [];
  for (const { runId } of turns.toReversed()) {
    entries = [...(await readTurn(scope, runId)), ...entries];
    // A newer summary may have kept entries of a turn not read yet.
    let newerSkipped = false;
    const summary = resolveSummaryCheckpoint(entries, () => (newerSkipped = true));
    if (summary && !newerSkipped) return { entries, readable: entries.slice(summary.startIndex) };
  }
  const summary = resolveSummaryCheckpoint(entries);
  return { entries, readable: entries.slice(summary?.startIndex ?? 0) };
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
  const { entries, readable } = await readTurns(scope, turns);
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
      known: readKnownContext(readable, platformToolName("pin")),
      ...(previousEnd ? { previousEnd } : {}),
    },
  };
}
