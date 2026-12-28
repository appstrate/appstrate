// SPDX-License-Identifier: Apache-2.0

/**
 * The row under the agent's side of a turn (`turn.tsx`): that it works, and for how long, while it
 * runs; its model and its actions once it ends. Its height is the same whatever it holds, so nothing
 * around it moves from one to the other.
 */

import * as React from "react";
import { useLiveElapsedMs } from "../use-live-elapsed-ms.ts";
import { ActivityLabel, ActivityLead } from "./activity-line.tsx";
import { useTranscriptText } from "./transcript-text.ts";
import { turnClock } from "./turn-clock.ts";

/** As tall as the button it may hold: 44 px on touch, a compact one under a mouse. */
export const ACTION_ROW_CLASS = "mt-1 flex h-11 items-center gap-2 desktop-pointer:h-7";

/** Always visible on touch; under a mouse, on hover of the turn or when one of its buttons is focused. */
export const ACTION_BAR_CLASS =
  "flex items-center gap-1 transition-opacity desktop-pointer:opacity-0 desktop-pointer:group-hover:opacity-100 desktop-pointer:focus-within:opacity-100";

export function TurnFooter({ children }: { children?: React.ReactNode }) {
  return <div className={ACTION_ROW_CLASS}>{children}</div>;
}

/** One full loop of the spark (each diagonal swaps twice), in ms (`.spark` in styles.css). */
const SPARK_LOOP_MS = 2400;

function Spark() {
  // Every mount joins one clock, so a loader mounted anew mid-turn does not restart.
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
function TurnClock({ startedAt }: { startedAt: string | undefined }) {
  const { locale } = useTranscriptText();
  const clock = turnClock(useLiveElapsedMs(startedAt), locale);
  return clock ? (
    <span aria-hidden className="shrink-0 tabular-nums">
      {clock}
    </span>
  ) : null;
}

/** The one status region of a running turn: the spark, that the model thinks, since when. */
export function WorkingStatus({
  startedAt,
  step,
}: {
  /** ISO; without it there is no clock. */
  startedAt: string | undefined;
  /** The step in progress (`stepInHand`), announced in place of the visible text. */
  step?: string | undefined;
}) {
  const { t } = useTranscriptText();
  const thinking = t("reasoning.running");
  return (
    <div
      role="status"
      data-testid="turn-status"
      className="text-muted-foreground flex min-w-0 items-center gap-2 text-sm"
    >
      <ActivityLead>
        <Spark />
      </ActivityLead>
      <span aria-hidden className="flex min-w-0">
        <ActivityLabel active>{thinking}</ActivityLabel>
      </span>
      <span className="sr-only">{step ?? thinking}</span>
      <TurnClock startedAt={startedAt} />
    </div>
  );
}

/** The model that answered, and through which connection; assistive tech reads the whole `sentence`. */
export function TurnModel({
  model,
  connection,
  sentence,
}: {
  model: string;
  connection?: string | null | undefined;
  sentence: string;
}) {
  return (
    <span className="text-muted-foreground max-w-[20rem] min-w-0 truncate text-xs" title={sentence}>
      <span aria-hidden>{connection ? `${model} · ${connection}` : model}</span>
      <span className="sr-only">{sentence}</span>
    </span>
  );
}
