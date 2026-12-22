// SPDX-License-Identifier: Apache-2.0

import type { TFunction } from "i18next";
import type { SubRunsSummary } from "@appstrate/shared-types";

/** What a surface calls the runs below a run: a run screen its sub-runs, a conversation its sub-agents. */
export type SubRunsNoun = "agents:runs.subRuns" | "chat:transcript.run.subAgents";

/** What a run says of the runs below it: the parts worth a word, and the whole as one sentence. */
export function describeSubRuns(
  { total, failed, active }: SubRunsSummary,
  t: TFunction,
  noun: SubRunsNoun = "agents:runs.subRuns",
) {
  const parts = {
    failed: failed > 0 ? t("runs.subRunsFailed", { ns: "agents", count: failed }) : null,
    active: active > 0 ? t("runs.subRunsActive", { ns: "agents", count: active }) : null,
  };
  const sentence = [t(noun, { count: total }), parts.failed, parts.active]
    .filter(Boolean)
    .join(", ");
  return { ...parts, sentence };
}
