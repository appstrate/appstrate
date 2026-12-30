// SPDX-License-Identifier: Apache-2.0

/**
 * The row under each side of a turn (`turn.tsx`). The agent's says that it works, and since when, when
 * nothing above does; its model and its actions once it ends. The height of a row is the same whatever
 * it holds, nothing included, so nothing around it moves from one to the other.
 */

import * as React from "react";
import { ListTree } from "lucide-react";
import { cn } from "../cn.ts";
import { Button } from "../components/button.tsx";
import { CopyButton } from "../components/copy-button.tsx";
import { ActivityLabel, ActivityLead } from "./activity-line.tsx";
import { stepInHand, userPartText, workPlace, type TranscriptBlock } from "./transcript-rows.ts";
import { useTranscriptText } from "./transcript-text.ts";
import { Spark, TurnClock } from "./turn-loader.tsx";

/** As tall as the button it may hold: 44 px on touch, a compact one under a mouse. */
const ACTION_ROW_CLASS = "@container/turn mt-1 flex h-11 items-center gap-2 desktop-pointer:h-7";

/**
 * Always visible on touch; under a mouse, on hover of the turn, or while one of its buttons is focused
 * or leads to what is open ({@link TraceButton}).
 */
const ACTION_BAR_CLASS =
  "flex items-center gap-1 transition-opacity desktop-pointer:opacity-0 desktop-pointer:group-hover:opacity-100 desktop-pointer:focus-within:opacity-100 desktop-pointer:has-[[aria-current=true]]:opacity-100";

export function TurnFooter({ children }: { children?: React.ReactNode }) {
  return (
    <div data-testid="turn-row" className={ACTION_ROW_CLASS}>
      {children}
    </div>
  );
}

/** Copies what one side said, read at the click. */
function CopySaid({ said }: { said: () => string }) {
  return <CopyButton getValue={said} className="[&_svg]:size-3.5" />;
}

/** The person's row: the copy of what they `said`, what else the host offers, then its `versions`, always in view. */
export function UserTurnFooter({
  said,
  versions,
  children,
}: {
  /** Absent when there is nothing to copy. */
  said?: (() => string) | undefined;
  versions?: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    <div className="flex max-w-full items-center justify-end">
      <div className={cn("desktop-pointer:h-7 mt-0.5 h-11", ACTION_BAR_CLASS)}>
        {said && <CopySaid said={said} />}
        {children}
      </div>
      {versions}
    </div>
  );
}

/**
 * Opens the Trace of a turn that ended, beside its copy; `current` while it is open there. Its icon
 * alone in a narrow row, which may end on what is never cut.
 */
function TraceButton({
  current,
  ...props
}: { current: boolean } & Pick<
  React.ComponentProps<typeof Button>,
  "aria-label" | "onClick" | "render"
>) {
  const { t } = useTranscriptText();
  return (
    <Button
      {...props}
      variant="ghost"
      size="sm"
      className={cn(
        "text-muted-foreground desktop-pointer:h-7 h-11 gap-1.5 px-2 text-xs font-normal @max-xs/turn:min-w-11",
        current && "bg-accent text-foreground",
      )}
      aria-current={current || undefined}
    >
      <ListTree />
      <span className="@max-xs/turn:sr-only">{t("context.tabs.trace")}</span>
    </Button>
  );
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
 * The one status region of a running turn. It announces the step in progress, and shows that the model
 * thinks, between the spark and the clock, when nothing above says so ({@link workPlace}).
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
          <TurnClock startedAt={startedAt} />
        </>
      ) : null}
      {said ? <span className="sr-only">{said}</span> : null}
    </div>
  );
}

/** The model that answered, and through which connection; assistive tech reads a whole sentence. */
function TurnModel({
  model,
  connection,
  failed,
}: {
  model: string;
  connection: string | null | undefined;
  failed: boolean;
}) {
  const { t } = useTranscriptText();
  const sentence = [
    t(failed ? "model.failedWith" : "model.answeredBy", { model }),
    ...(connection ? [t("model.servedBy", { connection })] : []),
  ].join(" · ");
  return (
    <span className="text-muted-foreground max-w-[20rem] min-w-0 truncate text-xs" title={sentence}>
      <span aria-hidden>{connection ? `${model} · ${connection}` : model}</span>
      <span className="sr-only">{sentence}</span>
    </span>
  );
}

/** What the agent's row holds once its turn ended: who answered, the copy of what it said, its Trace. */
export function TurnSignature({
  model,
  connection,
  failed,
  said,
  trace,
}: {
  /** `null` when none signs the turn. */
  model: string | null | undefined;
  connection: string | null | undefined;
  /** The model answered nothing. */
  failed: boolean;
  /** Absent when there is nothing to copy. */
  said: (() => string) | undefined;
  /** Absent where the Trace does not open. */
  trace: React.ComponentProps<typeof TraceButton> | undefined;
}) {
  return (
    <>
      {model && <TurnModel model={model} connection={connection} failed={failed} />}
      <div className={cn("shrink-0 @max-xs/turn:gap-0", ACTION_BAR_CLASS)}>
        {said && <CopySaid said={said} />}
        {trace && <TraceButton {...trace} />}
      </div>
    </>
  );
}
