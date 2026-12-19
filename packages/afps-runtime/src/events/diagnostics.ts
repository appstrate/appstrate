// SPDX-License-Identifier: Apache-2.0

import type { RunEvent } from "@afps-spec/types";
import { parseTokenUsage } from "@appstrate/afps-shared/token-usage";

/**
 * Read the `appstrate.metric` event (the run's cumulative usage and cost); `null` for any other
 * event. The transcript rides its own event (`readTranscriptEntryEvent`).
 */
export function readRunMetric(event: RunEvent) {
  if (event.type !== "appstrate.metric") return null;
  const { usage, tiersDropped } = parseTokenUsage(event.usage);
  return {
    usage,
    tiersDropped,
    invalidUsage: event.usage != null && !usage,
    cost: typeof event.cost === "number" && Number.isFinite(event.cost) ? event.cost : null,
  } as const;
}
