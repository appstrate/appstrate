// SPDX-License-Identifier: Apache-2.0

// The warning step left when the chosen model no longer loaded and the org default served
// instead (`modelFallbackSteps`, `apps/api/src/services/run-context-builder.ts`).

import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import { asRecordOrNull } from "@appstrate/core/safe-json";

const MODEL_FALLBACK_CODE = "model_fallback";

export interface RunModelFallback {
  /** What was asked for: an organization model id, free text on the wire. */
  pinnedModelId: string;
  /** The label of the model that served the run. */
  model: string;
}

/** The run's `model_fallback` warning step, or null (a run writes at most one). */
export function findModelFallback(
  entries: readonly PublicTranscriptEntry[] | undefined,
): RunModelFallback | null {
  for (const entry of entries ?? []) {
    if (entry.kind !== "step" || entry.type !== "warning") continue;
    const data = asRecordOrNull(entry.data);
    if (data?.code !== MODEL_FALLBACK_CODE) continue;
    const { pinned_model_id: pinnedModelId, model } = data;
    return typeof pinnedModelId === "string" && typeof model === "string"
      ? { pinnedModelId, model }
      : null;
  }
  return null;
}
