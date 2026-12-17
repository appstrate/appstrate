// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * Usage of a Pi loop, added once per paid call: each model request (an assistant message) and
 * each compaction pass, the one paid call Pi never reports as a message. Counters and tier bands
 * by `addRequestUsage`; the cost is Pi's own (`calculateCost` against the model's rates), summed,
 * and withheld for an unpriced model whose zero rates are a placeholder.
 */

import { zeroTokenUsage, type TokenUsage } from "@appstrate/afps-runtime/runner";
import type { ModelCost } from "@appstrate/core/module";
import { addRequestUsage } from "../pi-model.ts";
import type { PiSdkUsage } from "../pi-sdk.ts";

/** What is read of Pi's `Usage`: every field optional, a scripted event may omit any. */
export interface PiUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  cost?: { total?: number };
}

// Compile error if Pi's `Usage` stops fitting the view above.
const _assertUsageConforms: PiUsage = {} as PiSdkUsage;
void _assertUsageConforms;

export interface UsageAccumulator {
  /** Adds one paid call; returns that call's own usage. */
  add(usage: PiUsage): TokenUsage;
  /** The loop's total so far. */
  total(): TokenUsage;
  /** The loop's cost so far in USD; `undefined` for an unpriced model. */
  cost(): number | undefined;
}

export function createUsageAccumulator(opts: {
  cost?: ModelCost | null;
  unpriced?: boolean;
}): UsageAccumulator {
  let total = zeroTokenUsage();
  let cost = 0;
  return {
    add(usage) {
      total = addRequestUsage(total, usage, opts.cost);
      cost += usage.cost?.total ?? 0;
      return addRequestUsage(zeroTokenUsage(), usage, opts.cost);
    },
    total: () => ({ ...total }),
    cost: () => (opts.unpriced ? undefined : cost),
  };
}
