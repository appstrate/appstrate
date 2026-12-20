// SPDX-License-Identifier: Apache-2.0

/**
 * A running turn's one status region (`ThinkingStatus`, the e2e/bench hook reads its test id): in
 * the lead of the line the turn is on (its running activity, the run it waits on), else on a
 * loading line of its own (`LoadingLine`) while the reply has nothing else to show it on.
 */

import * as React from "react";
import { useChatHost } from "./runtime-context.ts";
import { useTurnClock } from "./use-turn-clock.ts";
import {
  ACTIVITY_BLOCK_CLASS,
  ActivityLabel,
  ActivityLine,
} from "@appstrate/ui/transcript/activity-line";

/** One full loop of the spark (each diagonal swaps twice), in ms (`.spark` in styles.css). */
const SPARK_LOOP_MS = 2400;

/** The spark loader, announcing `label`, the step in progress, as visually hidden text. */
export function ThinkingStatus({ label }: { label: string }) {
  // Every mount joins one clock, so the loader moving between lines mid-turn does not restart.
  const [phase] = React.useState(() => `${-(performance.now() % SPARK_LOOP_MS)}ms`);
  return (
    <span
      className="flex size-4 items-center justify-center"
      role="status"
      data-testid="chat-thinking-status"
    >
      <span aria-hidden className="spark" style={{ "--spark-phase": phase } as React.CSSProperties}>
        <i />
        <i />
        <i />
        <i />
      </span>
      <span className="sr-only">{label}</span>
    </span>
  );
}

/** The running turn's clock, out of the line's accessible name: it ticks every second. */
export function TurnClock() {
  const clock = useTurnClock(true);
  return clock ? (
    <span aria-hidden className="shrink-0 tabular-nums">
      {clock}
    </span>
  ) : null;
}

/** The spark, the model thinking and the clock, while no other line holds the turn's status. */
export function LoadingLine() {
  const { t } = useChatHost();
  const label = t("reasoning.running");
  return (
    <ActivityLine lead={<ThinkingStatus label={label} />} className={ACTIVITY_BLOCK_CLASS}>
      <ActivityLabel active>{label}</ActivityLabel>
      <TurnClock />
    </ActivityLine>
  );
}
