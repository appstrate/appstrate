// SPDX-License-Identifier: Apache-2.0

/** The `turn_end` step that closes a message: how it ended, and on what model. */

import type { TerminalRunStatus } from "@appstrate/core/run-status";
import type { TranscriptStep } from "../state/transcript.ts";
import type { RunSinkContext } from "../../types/run-sink.ts";

/** What answered a message, as its end records it: read when the model itself is gone. */
export interface AnsweringModel {
  /** The preset's id (org model row id). */
  id: string | null;
  label: string | null;
  connectionLabel: string | null;
}

/** The model half of a `turn_end`'s data. */
export function answeredBy({ id, label, connectionLabel }: AnsweringModel) {
  return {
    ...(id ? { model_id: id } : {}),
    ...(label ? { model_label: label } : {}),
    ...(connectionLabel ? { connection_label: connectionLabel } : {}),
  };
}

export function turnEndStep(data: Record<string, unknown>): TranscriptStep {
  return { kind: "step", type: "turn_end", level: "info", data };
}

/**
 * The end of a message its loop did not close as its run ended: stopped from outside, its process
 * gone, or its question not stored.
 */
export function cutMessageEnd(
  run: Pick<RunSinkContext, "modelId" | "modelLabel" | "modelConnectionLabel">,
  status: TerminalRunStatus,
): TranscriptStep {
  return turnEndStep({
    finish_reason: status === "cancelled" ? "cancelled" : "error",
    ...answeredBy({
      id: run.modelId,
      label: run.modelLabel,
      connectionLabel: run.modelConnectionLabel,
    }),
  });
}
