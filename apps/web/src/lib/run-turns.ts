// SPDX-License-Identifier: Apache-2.0

import type { TFunction } from "i18next";
import type { AgentDetail, EnrichedRun, RelatedRun } from "@appstrate/shared-types";
import { shownRunNumber } from "./run-title";
import { VERSION_DRAFT } from "./version-selector";

/** What a run says of the one it continues. */
type RunTurn = Pick<EnrichedRun, "previous_response_id" | "previous_run" | "conversation_id">;

/** The run it continued was deleted: its conversation alone still says there was one. */
function lostPreviousTurn(run: Pick<RunTurn, "previous_response_id" | "conversation_id">) {
  return !!run.conversation_id && !run.previous_response_id;
}

/**
 * The run `run` continues, in words and by its number when it has one to show, and that run when
 * there is one to open: none once deleted, none when the reader may not read it. Null for a run that
 * continues none.
 */
export function describePreviousTurn(
  run: RunTurn,
  t: TFunction,
): { words: string; number: number | null; previous: RelatedRun | null; deleted: boolean } | null {
  if (lostPreviousTurn(run)) {
    const words = t("runs.continuesDeleted", { ns: "agents" });
    return { words, number: null, previous: null, deleted: true };
  }
  if (!run.previous_response_id) return null;
  const previous = run.previous_run;
  const number = previous && shownRunNumber(previous);
  const words = number
    ? t("runs.continues", { ns: "agents", number })
    : t("runs.continuesOther", { ns: "agents" });
  return { words, number, previous, deleted: false };
}

/** Why the server is sure to refuse a replay of `run` for the run it continues; null otherwise. */
export function turnReplayRefusal(
  run: RunTurn & Pick<EnrichedRun, "version_ref">,
  agent: Pick<AgentDetail, "source" | "home_writable">,
) {
  if (lostPreviousTurn(run)) return "run.rerunPreviousDeleted";
  if (!run.previous_response_id) return null;
  // The launch reads the previous run, and asks more than the right to name it.
  if (!run.previous_run) return "run.rerunPreviousUnreadable";
  // Who cannot edit the agent replays its published version (`replayVersion`), and a run continues
  // one of its own version only. A system agent has one definition, whatever the version asked.
  const sendsAnotherVersion =
    run.version_ref === VERSION_DRAFT && !agent.home_writable && agent.source !== "system";
  return sendsAnotherVersion ? "run.rerunPreviousDraft" : null;
}
