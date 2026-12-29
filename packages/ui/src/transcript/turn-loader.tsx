// SPDX-License-Identifier: Apache-2.0

/**
 * The loader of a running turn: the spark, and since when the turn runs. Where it stands is the rule
 * of {@link workPlace}: at the end of the line at work ({@link TurnLoader}), or in the row under the
 * turn (`WorkingStatus`), around its text.
 */

import * as React from "react";
import { useLiveElapsedMs } from "../use-live-elapsed-ms.ts";
import { useTranscriptText } from "./transcript-text.ts";
import { turnClock } from "./turn-clock.ts";

/** One full loop of the spark (each diagonal swaps twice), in ms (`.spark` in styles.css). */
const SPARK_LOOP_MS = 2400;

export function Spark() {
  // Every mount joins one clock, so a loader that moves mid-turn does not restart.
  const [phase] = React.useState(() => `${-(performance.now() % SPARK_LOOP_MS)}ms`);
  return (
    <span aria-hidden className="spark" style={{ "--spark-phase": phase } as React.CSSProperties}>
      <i />
      <i />
      <i />
      <i />
    </span>
  );
}

/** Out of what is announced: it ticks every second. */
export function TurnClock({ startedAt }: { startedAt: string | undefined }) {
  const { locale } = useTranscriptText();
  const clock = turnClock(useLiveElapsedMs(startedAt), locale);
  return clock ? (
    <span aria-hidden className="shrink-0 tabular-nums">
      {clock}
    </span>
  ) : null;
}

/** Last on its line: the clock widens as it counts, and nothing follows it. */
export function TurnLoader({ startedAt }: { startedAt: string | undefined }) {
  return (
    <>
      <Spark />
      <TurnClock startedAt={startedAt} />
    </>
  );
}
