// SPDX-License-Identifier: Apache-2.0

/**
 * A run a tool call names, drawn as that run wherever the call is: folded, what its row says
 * ({@link runSummary}); open, what it did ({@link RunWork}), drawn as the transcript holding it is
 * and in its flow. Nothing is read before the first opening, and a folded panel is unmounted: a
 * long run stays light. For a reader who follows the work (`activity-auto-open.ts`) it reads open
 * while it is known to run.
 */

import * as React from "react";
import { BotIcon, ExternalLinkIcon } from "lucide-react";
import { cn } from "../cn.ts";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../components/collapsible.tsx";
import {
  ACTIVITY_BLOCK_CLASS,
  ACTIVITY_CONTENT_CLASS,
  ActivityChevron,
  ActivityRail,
  ActivityTrigger,
  FailedGlyph,
} from "./activity-line.tsx";
import { useActivityAutoOpenEnabled } from "./activity-auto-open.ts";
import { CallName } from "./call-step.tsx";
import {
  isFailedRunStatus,
  isTerminalRunStatus,
  launchEndKey,
  runCallLabel,
  runCallStatus,
  runSummary,
  type RunCall,
} from "./run-call.ts";
import { NestedRunHostContext } from "./nested-run-host.ts";
import { RUN_HEAD_ROW_CLASS, RUN_HEAD_STACK_CLASS, RunHead } from "./run-head.tsx";
import { RunWork } from "./run-work.tsx";
import type { AgentGlyph } from "./subject-glyph.tsx";
import type { TranscriptSlots } from "./transcript-blocks.tsx";
import type { ToolCallItem } from "./transcript-rows.ts";
import { useRunWork } from "./use-run-work.ts";
import { useTranscriptText } from "./transcript-text.ts";

/** What a host says of a run besides what its call says. */
export interface NestedRunSlot {
  /** Its name (the agent's title). Default: its row's, else what the call's arguments name. */
  title?: string;
  /** The reader may not read the run: nothing will report on it, and nothing opens. */
  unreadable?: boolean;
  /** Replaces the header's lead (the agent's glyph). */
  lead?: React.ReactNode;
  /** After the summary. Default: the host's link to the run's page. */
  trailing?: React.ReactNode;
  /** Under the header, outside the fold (the run's files, a notice). */
  under?: React.ReactNode;
  /** Around what the run did, once open (what the host knows of the runs inside it). */
  around?: ((content: React.ReactNode) => React.ReactNode) | undefined;
  /** Props of the block's root (the chat's reveal anchor). */
  root?: React.HTMLAttributes<HTMLDivElement> & Record<`data-${string}`, string | undefined>;
  /** Called each time the run's transcript, once read, announces a file not seen yet. */
  onFilesPublished?: () => void;
}

export interface NestedRunBlockProps {
  item: ToolCallItem;
  call: RunCall;
  /** What the reader chose; `undefined` until they toggle it. */
  open: boolean | undefined;
  onOpenChange: (open: boolean) => void;
  /** Its line opens elsewhere: its name is a button calling it, its chevron alone unfolds the run. */
  onOpen?: (() => void) | undefined;
  /** The transcript around the call still runs. */
  aroundRunning: boolean;
  slot?: NestedRunSlot | undefined;
  /** What the call keeps in view under the run (its connect cards). */
  breakout?: React.ReactNode;
  /** The host's, for the run's own lines. */
  agentGlyph?: AgentGlyph | undefined;
}

const RUN_NAME_CLASS = "h-auto items-start @max-xl/run:grow";
const RUN_LINES: TranscriptSlots = { activityIcon: true };

/** The link to the page of a run of `agent`, as a run's header draws it. */
export function RunPageLink({ href, agent }: { href: string; agent: string }) {
  const { t } = useTranscriptText();
  return (
    <a
      href={href}
      className="hover:text-foreground flex h-full shrink-0 items-center"
      title={t("run.openPage")}
      aria-label={`${t("run.openPage")} · ${agent}`}
    >
      <ExternalLinkIcon className="size-3.5" />
    </a>
  );
}

/** Beside the name or under it (`run-head.tsx`), breaking between two figures only. */
function RunFigures({ figures, failedBelow }: { figures: string[]; failedBelow: number }) {
  const { t } = useTranscriptText();
  return (
    <span className="text-muted-foreground min-w-0 text-xs first-letter:uppercase">
      {figures.length > 1
        ? figures.map((figure, index) => (
            <React.Fragment key={index}>
              {index > 0 ? " " : null}
              <span className="whitespace-nowrap">
                {index < figures.length - 1 ? `${figure} ·` : figure}
              </span>
            </React.Fragment>
          ))
        : figures[0]}{" "}
      {failedBelow > 0 ? (
        <span className="text-destructive whitespace-nowrap">
          ({t("transcript.run.failures", { count: failedBelow })})
        </span>
      ) : null}
    </span>
  );
}

export function NestedRunBlock({
  item,
  call,
  open,
  onOpenChange,
  onOpen,
  aroundRunning,
  slot,
  breakout,
  agentGlyph,
}: NestedRunBlockProps) {
  const text = useTranscriptText();
  const { t } = text;
  const host = React.useContext(NestedRunHostContext);
  const { runId, launchFailed } = call;
  const spaceId = call.spaceId ?? host?.spaceId ?? null;

  const facts = runId ? host?.runs?.get(runId) : undefined;
  const status = runCallStatus(item, call, facts);
  const terminal = isTerminalRunStatus(status);
  const launchEnd = launchEndKey(item, call);
  const launching = runId === null && launchEnd === null;
  const unreadable = slot?.unreadable === true;
  // What says a run goes: the host reports it, the call is still running, or the transcript around
  // it runs and the call was not cut short. A launch's stored `pending` says nothing by itself.
  const goes =
    !terminal &&
    !launchFailed &&
    !unreadable &&
    (facts !== undefined ||
      item.state === "running" ||
      (aroundRunning && item.state !== "interrupted"));
  // A run in flight is open for a reader who follows the work, like the activity a transcript is
  // on. A launch's stored `pending` says nothing of a run launched by a settled transcript: only a
  // reported status opens that one, so a reloaded history does not flash open.
  const autoOpen = useActivityAutoOpenEnabled();
  const shown = open ?? (autoOpen && goes && (facts !== undefined || aroundRunning));
  // Read from its first opening on: folded again, it is not read anew when reopened.
  const [opened, setOpened] = React.useState(shown);
  if (shown && !opened) setOpened(true);
  const work = useRunWork({
    runId,
    spaceId,
    read: opened,
    status,
    goes,
    onFilesPublished: slot?.onFilesPublished,
  });
  const { inFlight } = work;

  const title =
    slot?.title ??
    facts?.name ??
    runCallLabel(item.arguments, call.packageId) ??
    t("run.fallbackLabel");
  const summary = launchEnd
    ? [t(launchEnd)]
    : unreadable
      ? [t("run.noAccess")]
      : runSummary(text, {
          status,
          launching,
          running: inFlight,
          waiting: facts?.status === "pending",
          ended: work.ended,
          facts,
          heldTools:
            shown && work.reading.status === "ready"
              ? work.items.filter((held) => held.kind === "tool").length
              : undefined,
        });
  const failedBelow = facts?.subRuns?.failed ?? 0;
  const failure = launchFailed
    ? t("run.launchFailed")
    : isFailedRunStatus(status)
      ? t(`common:status.${status}`)
      : undefined;
  const href =
    runId && spaceId && host?.runHref
      ? host.runHref({ runId, spaceId, ...(call.packageId ? { packageId: call.packageId } : {}) })
      : undefined;
  const link = href ? <RunPageLink href={href} agent={title} /> : null;
  const name = (
    <span
      className={cn(
        RUN_HEAD_STACK_CLASS,
        "gap-x-1.5 @max-xl/run:flex-col @max-xl/run:flex-nowrap @max-xl/run:items-stretch",
      )}
    >
      <CallName label={title} running={inFlight} />
      {summary.length > 0 || failedBelow > 0 ? (
        <RunFigures figures={summary} failedBelow={failedBelow} />
      ) : null}
    </span>
  );
  const unfold = (
    <span className={RUN_HEAD_ROW_CLASS}>
      <ActivityChevron />
    </span>
  );
  const opening = onOpen ? (
    <ActivityTrigger className={RUN_NAME_CLASS} onClick={onOpen}>
      {name}
    </ActivityTrigger>
  ) : null;
  const lead = slot?.lead === undefined ? <BotIcon aria-hidden /> : slot.lead;
  const trailing = slot?.trailing === undefined ? link : slot.trailing;
  const controls =
    trailing || failure ? (
      <>
        {trailing}
        {failure ? <FailedGlyph label={failure} /> : null}
      </>
    ) : null;
  const canOpen = runId !== null && host !== null && spaceId !== null && !unreadable;

  return (
    <div
      {...slot?.root}
      className={cn(ACTIVITY_BLOCK_CLASS, slot?.root?.className)}
      data-run-id={runId ?? undefined}
    >
      {canOpen ? (
        <Collapsible open={shown} onOpenChange={onOpenChange}>
          <RunHead lead={lead} controls={controls}>
            {opening}
            {opening ? (
              <CollapsibleTrigger
                aria-label={t("transcript.run.unfold", { agent: title })}
                render={
                  <ActivityTrigger className="desktop-pointer:min-w-0 h-auto min-w-11 items-start justify-center px-1" />
                }
              >
                {unfold}
              </CollapsibleTrigger>
            ) : (
              <CollapsibleTrigger render={<ActivityTrigger className={RUN_NAME_CLASS} />}>
                {name}
                {unfold}
              </CollapsibleTrigger>
            )}
          </RunHead>
          <CollapsibleContent className={ACTIVITY_CONTENT_CLASS}>
            <ActivityRail>
              <RunWork
                work={work}
                agentGlyph={agentGlyph}
                slots={RUN_LINES}
                around={slot?.around}
              />
            </ActivityRail>
          </CollapsibleContent>
        </Collapsible>
      ) : (
        <RunHead lead={lead} controls={controls}>
          {opening ?? name}
        </RunHead>
      )}
      {slot?.under}
      {breakout}
    </div>
  );
}
