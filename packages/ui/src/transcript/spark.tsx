// SPDX-License-Identifier: Apache-2.0

import * as React from "react";

/** One full loop of the spark (each diagonal swaps twice), in ms (`.spark` in styles.css). */
const SPARK_LOOP_MS = 2400;

/** The loader of a running turn: where it stands is {@link workPlace}'s rule. */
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
