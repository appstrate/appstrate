// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

import type { RunEvent } from "../types/index.ts";
import type { TokenUsage } from "../types/run-result.ts";

interface EventBase {
  runId: string;
  timestamp: number;
}

/**
 * The run's token-usage metric: running totals, never a delta. `cost` is omitted for an unpriced
 * model. `timestamp` is the caller's, so this module stays free of ambient time.
 */
export function buildMetric(base: EventBase, usage: TokenUsage, cost?: number): RunEvent {
  return {
    type: "appstrate.metric",
    timestamp: base.timestamp,
    runId: base.runId,
    usage,
    ...(cost !== undefined ? { cost } : {}),
  };
}
