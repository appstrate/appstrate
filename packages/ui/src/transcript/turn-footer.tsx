// SPDX-License-Identifier: Apache-2.0

/**
 * The row under the agent's side of a turn (`turn.tsx`): for how long it has run while it does, and
 * that it works when nothing above says so; its model and its actions once it ends. Its height is
 * the same whatever it holds, so nothing around it moves from one to the other.
 */

import * as React from "react";
import { useLiveElapsedMs } from "../use-live-elapsed-ms.ts";
import { ActivityLabel, ActivityLead } from "./activity-line.tsx";
import { Spark } from "./spark.tsx";
import { stepInHand, userPartText, workPlace, type TranscriptBlock } from "./transcript-rows.ts";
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

/** A text that has not grown for this long hides work: the model writes what is not drawn yet. */
const FROZEN_MS = 2000;

/** Whether `written` has stayed the same for {@link FROZEN_MS}; never while it is `undefined`. */
function useFrozen(written: string | undefined): boolean {
  const [frozen, setFrozen] = React.useState<string>();
  React.useEffect(() => {
    if (written === undefined) return;
    const timer = setTimeout(() => setFrozen(written), FROZEN_MS);
    return () => clearTimeout(timer);
  }, [written]);
  return written !== undefined && frozen === written;
}

/** How much the text a transcript ends on holds. */
function writtenSoFar(blocks: readonly TranscriptBlock[]): string | undefined {
  const last = blocks[blocks.length - 1];
  if (last?.kind !== "message") return undefined;
  return `${blocks.length}:${last.parts.map(userPartText).join("").length}`;
}

/**
 * The one status region of a running turn: since when it runs, after the spark and that the model
 * thinks when nothing above says so ({@link workPlace}). It announces the step in progress.
 */
export function WorkingStatus({
  startedAt,
  blocks,
  starting = false,
}: {
  /** ISO; without it there is no clock. */
  startedAt: string | undefined;
  /** What the turn wrote so far. */
  blocks: readonly TranscriptBlock[];
  /** What runs the agent is still being set up: the model has not been asked. */
  starting?: boolean;
}) {
  const { t } = useTranscriptText();
  const place = workPlace(blocks);
  const frozen = useFrozen(place === "text" ? writtenSoFar(blocks) : undefined);
  const thinking = t(starting ? "run.booting" : "reasoning.running");
  const idle = place === "row" || frozen;
  const unnamed = place === "text" ? t("turn.writing") : place === "none" ? undefined : thinking;
  const said = idle ? thinking : (stepInHand(blocks, t) ?? unnamed);
  return (
    <div
      role="status"
      data-testid="turn-status"
      className="text-muted-foreground flex min-w-0 items-center gap-2 text-sm"
    >
      {idle ? (
        <>
          <ActivityLead>
            <Spark />
          </ActivityLead>
          <span aria-hidden className="flex min-w-0">
            <ActivityLabel active>{thinking}</ActivityLabel>
          </span>
        </>
      ) : null}
      {said ? <span className="sr-only">{said}</span> : null}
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
