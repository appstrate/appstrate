// SPDX-License-Identifier: Apache-2.0

import type { TFunction } from "i18next";
import type { SubRunsSummary } from "@appstrate/shared-types";

export type RunCounts = Pick<SubRunsSummary, "total" | "failed" | "active">;

/** Several runs in words: `whole` for their number, the parts worth a word, and one sentence. */
export function describeRunCounts({ failed, active }: RunCounts, whole: string, t: TFunction) {
  const parts = {
    failed: failed > 0 ? t("runs.subRunsFailed", { ns: "agents", count: failed }) : null,
    active: active > 0 ? t("runs.subRunsActive", { ns: "agents", count: active }) : null,
  };
  const sentence = [whole, parts.failed, parts.active].filter(Boolean).join(", ");
  return { whole, ...parts, sentence };
}

/** What a run says of the runs below it. */
export const describeSubRuns = (subRuns: RunCounts, t: TFunction) =>
  describeRunCounts(subRuns, t("runs.subRuns", { ns: "agents", count: subRuns.total }), t);
