// SPDX-License-Identifier: Apache-2.0

import type { TFunction } from "i18next";
import type { ModelErrorReason } from "@appstrate/core/model-error";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import { asRecordOrNull } from "@appstrate/core/safe-json";
import type { components } from "../api/client";

type RunModelError = NonNullable<components["schemas"]["Run"]["model_error"]>;

/** Sentences for the structured reasons a refusal can name, read before the category's own. */
const RUN_ERROR_REASON_KEY: Record<ModelErrorReason, string> = {
  // Only a platform release clears it: the sentence offers no retry nor reconnection.
  runtime_version_too_old: "run.error.runtimeVersionTooOld",
};

/**
 * The structured reason (`data.reason`) of a run's error step, or null. A reason this page has
 * no sentence for is none.
 */
export function findRunErrorReason(
  entries: readonly PublicTranscriptEntry[] | undefined,
): ModelErrorReason | null {
  for (const entry of entries ?? []) {
    if (entry.kind !== "step" || entry.type !== "error") continue;
    const reason = asRecordOrNull(entry.data)?.reason;
    if (
      typeof reason === "string" &&
      Object.prototype.hasOwnProperty.call(RUN_ERROR_REASON_KEY, reason)
    ) {
      return reason as ModelErrorReason;
    }
  }
  return null;
}

/**
 * The sentence a run's failure is shown as, chosen from what the server classified
 * (`status`, the transcript's `errorReason`, `model_error`), never from the verbatim
 * `error` text, which is shown as written only when nothing classified it.
 */
export function runErrorText(
  run: { status: string; error?: string | null; model_error?: RunModelError | null },
  t: TFunction,
  errorReason: ModelErrorReason | null = null,
): string {
  // A `cancelled` run is only ever a member's cancellation (`POST /api/runs/{id}/cancel`).
  if (run.status === "cancelled") return t("run.cancelledByUser");
  const failure = run.model_error;
  const reason = failure?.reason ?? errorReason;
  if (reason) return t(RUN_ERROR_REASON_KEY[reason]);
  if (failure?.category === "credential_unavailable") return t("run.error.modelRefused");
  if (failure?.category === "rate_limited") return t("run.error.modelRateLimited");
  if (failure?.status != null && failure.message) {
    return t("run.error.model", { status: failure.status, message: failure.message });
  }
  return run.error ?? "";
}
