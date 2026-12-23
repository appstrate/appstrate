// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * Usage of a Pi loop, added once per paid call. Counters and tier bands by `addRequestUsage`; the
 * cost is Pi's own (`calculateCost` against the model's rates), summed, and withheld for an
 * unpriced model whose zero rates are a placeholder.
 *
 * The paid calls are read where they leave: {@link createModelRequestMeter} sees every request of
 * the session's model runtime — the loop's messages, each compaction summary (Pi reports a split
 * pass as one merged usage and none for a summary it discards), a cache warm — once each.
 */

import { zeroTokenUsage, type TokenUsage } from "@appstrate/afps-runtime/runner";
import type { ModelCost } from "@appstrate/core/module";
import { addRequestUsage } from "../pi-model.ts";
import type { ModelRuntime, PiSdkUsage } from "../pi-sdk.ts";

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
  /** Adds one paid call. */
  add(usage: PiUsage): void;
  /** The loop's total so far. */
  total(): TokenUsage;
  /** The loop's cost so far in USD; `undefined` for an unpriced model. */
  cost(): number | undefined;
}

/** One request's own usage, banded at the model's rates. */
export function requestUsage(usage: PiUsage, cost?: ModelCost | null): TokenUsage {
  return addRequestUsage(zeroTokenUsage(), usage, cost);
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
    },
    total: () => ({ ...total }),
    cost: () => (opts.unpriced ? undefined : cost),
  };
}

/** The final message of one model request: the object Pi hands its loop, so its identity. */
export interface MeteredRequest {
  usage?: PiUsage;
}

/** Every model request of one session, observed as it settles. */
export interface ModelRequestMeter {
  /**
   * Wraps the runtime's `streamSimple`. Installed last, over any routing, so it sees the stream
   * the session consumes.
   */
  install(runtime: Pick<ModelRuntime, "streamSimple">): void;
  /**
   * Called with each request's final message, before the session reads it. Subscribe before the
   * session's first request.
   */
  subscribe(listener: (request: MeteredRequest) => void): void;
  /** When a settled request was sent; `undefined` for one the meter did not see. */
  startedAt(request: MeteredRequest): number | undefined;
  /** Resolves once every request started so far has settled. */
  settled(): Promise<void>;
}

export function createModelRequestMeter(now: () => number = Date.now): ModelRequestMeter {
  const listeners: Array<(request: MeteredRequest) => void> = [];
  const inFlight = new Set<Promise<void>>();
  const starts = new WeakMap<MeteredRequest, number>();
  return {
    install(runtime) {
      const next = runtime.streamSimple.bind(runtime);
      runtime.streamSimple = (model, context, options) => {
        const startedAt = now();
        const stream = next(model, context, options);
        // Registered now: the result settles with the stream's terminal event, so this runs
        // before the session's own read of that event.
        const settled = stream.result().then(
          (message) => {
            starts.set(message, startedAt);
            for (const listener of listeners) {
              try {
                listener(message);
              } catch {
                // A listener's failure leaves the request to the others.
              }
            }
          },
          () => {},
        );
        inFlight.add(settled);
        void settled.finally(() => inFlight.delete(settled));
        return stream;
      };
    },
    subscribe(listener) {
      listeners.push(listener);
    },
    startedAt: (request) => starts.get(request),
    async settled() {
      await Promise.allSettled([...inFlight]);
    },
  };
}
