// SPDX-License-Identifier: Apache-2.0

import type { TFunction } from "i18next";
import type { SubRunsSummary } from "@appstrate/shared-types";

/** What a run says of the runs below it: the parts worth a word, and the whole as one sentence. */
export function describeSubRuns({ total, failed, active }: SubRunsSummary, t: TFunction) {
  const parts = {
    failed: failed > 0 ? t("runs.subRunsFailed", { ns: "agents", count: failed }) : null,
    active: active > 0 ? t("runs.subRunsActive", { ns: "agents", count: active }) : null,
  };
  const sentence = [t("runs.subRuns", { ns: "agents", count: total }), parts.failed, parts.active]
    .filter(Boolean)
    .join(", ");
  return { ...parts, sentence };
}
