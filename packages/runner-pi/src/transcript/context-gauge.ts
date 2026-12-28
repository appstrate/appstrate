// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * The context a conversation's next request carries: the tokens of the loop's last settled call, or
 * those a summary made since left, against the window and the threshold of the next summary. Never
 * the usage of the whole loop, which counts each request again.
 */

import { isOpeningMessage } from "../opening-call.ts";
import type { derivePiCompactionSettings } from "../pi-runner.ts";
import type { PiSdkUsage } from "../pi-sdk.ts";

/** As a `turn_end` step stores it. */
export interface ContextMeasure {
  tokens: number;
  window: number;
  compact_at: number;
  window_assumed?: true;
}

export interface ContextGauge {
  /** An assistant message Pi settled. */
  settled(message: object): void;
  /** A summary left `tokensAfter`; none known, or none left: nothing is measured until a call is. */
  summarized(tokensAfter: unknown): void;
  /** `tokens` go beside the last summary, which Pi's estimate does not see. */
  givenBack(tokens: number): void;
  measure(): ContextMeasure | undefined;
}

export function createContextGauge({
  sizing: { compaction, contextWindow },
  assumed,
  tokensOf,
}: {
  sizing: ReturnType<typeof derivePiCompactionSettings>;
  assumed?: boolean;
  tokensOf: (usage: PiSdkUsage) => number;
}): ContextGauge {
  let lastUsage: PiSdkUsage | undefined;
  let afterSummary: number | undefined;
  return {
    settled(message) {
      const { stopReason, usage } = message as { stopReason?: string; usage?: PiSdkUsage };
      if (stopReason === "error" || stopReason === "aborted" || isOpeningMessage(message)) return;
      lastUsage = usage;
      afterSummary = undefined;
    },
    summarized(tokensAfter) {
      afterSummary = typeof tokensAfter === "number" && tokensAfter > 0 ? tokensAfter : undefined;
    },
    givenBack(tokens) {
      if (afterSummary !== undefined) afterSummary += tokens;
    },
    measure() {
      const tokens = afterSummary ?? (lastUsage ? tokensOf(lastUsage) : 0);
      if (!tokens) return undefined;
      return {
        tokens,
        window: contextWindow,
        compact_at: contextWindow - (compaction.enabled ? compaction.reserveTokens : 0),
        ...(assumed ? { window_assumed: true } : {}),
      };
    },
  };
}
