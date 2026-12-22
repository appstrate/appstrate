// SPDX-License-Identifier: Apache-2.0

/**
 * A run a tool call names, drawn as that run wherever the call is (a chat reply, a run's Journal,
 * a run nested in either): folded, a header and what its row says of it ({@link runSummary}), a
 * failure below it included; opened, what the run did, live, on the rail an activity lays its
 * steps on: its reasoning, its activities, its system steps, its answer, drawn by the same renderer
 * as the transcript holding it ({@link TranscriptBlocks}), in that transcript's flow (it scrolls
 * with it, nothing of its own), and any run inside it the same way. Its system instructions and its
 * user-role messages (its prompt, its instruction) are its page's, never drawn here. A long run
 * stays light: its activities are folded, and a folded panel is unmounted. For a reader who follows
 * the work (`activity-auto-open.ts`) it reads open while it is known to run (the host reports it
 * running, or the transcript around it still runs) and folded once settled; otherwise folded
 * throughout. The reader's toggle holds either way. Its transcript is read from its first opening
 * on, never before. A run already open higher up is not opened again: its line says so and links to
 * its page.
 */

import * as React from "react";
import { BotIcon, ExternalLinkIcon } from "lucide-react";
import { cn } from "../cn.ts";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../components/collapsible.tsx";
import {
  ACTIVITY_BLOCK_CLASS,
  ACTIVITY_CONTENT_CLASS,
  ActivityChevron,
  ActivityLabel,
  ActivityLine,
  ActivityRail,
  ActivityTrigger,
  FailedGlyph,
} from "./activity-line.tsx";
import { useActivityAutoOpenEnabled } from "./activity-auto-open.ts";
import { CallName } from "./call-step.tsx";
import {
  isTerminalRunStatus,
  launchEndKey,
  runCallLabel,
  runCallStatus,
  runSummary,
  type RunCall,
} from "./run-call.ts";
import { NestedRunHostContext, OpenRunsContext } from "./nested-run-host.ts";
import { RUN_HEAD_ROW_CLASS, RUN_HEAD_STACK_CLASS, RunHead } from "./run-head.tsx";
import { useNestedRunReading } from "./nested-run-reading.ts";
import { usePublishedFiles } from "./published-files.ts";
import type { AgentGlyph } from "./subject-glyph.tsx";
import { nestedRunItems, transcriptBlocks, type ToolCallItem } from "./transcript-rows.ts";
import { useTranscriptText } from "./transcript-text.ts";
import { TranscriptBlocks } from "./transcript-view.tsx";

/** Marks `runId` open around `children`: a page showing a run's transcript wraps it in this. */
export function OpenRunScope({ runId, children }: { runId: string; children: React.ReactNode }) {
  const open = React.useContext(OpenRunsContext);
  const value = React.useMemo(() => [...open, runId], [open, runId]);
  return <OpenRunsContext value={value}>{children}</OpenRunsContext>;
}

/** What a host says of a run besides what its call says. */
export interface NestedRunSlot {
  /** Its name (the agent's title). Default: its row's, else what the call's arguments name. */
  title?: React.ReactNode;
  /** The reader may not read the run: nothing will report on it, and nothing opens. */
  unreadable?: boolean;
  /** Replaces the header's lead (the chat's status region while the turn waits on the run). */
  lead?: React.ReactNode;
  /** After the summary (the agent's glyph, the run page's link). Default: the host's link. */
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
  /** The transcript around the call still runs. */
  aroundRunning: boolean;
  slot?: NestedRunSlot | undefined;
  /** What the call keeps in view under the run (its connect cards). */
  breakout?: React.ReactNode;
  /** The host's, for the run's own lines. */
  agentGlyph?: AgentGlyph | undefined;
}

/** The link to a run's own page, as a run's header draws it. */
export function RunPageLink({ href }: { href: string }) {
  const { t } = useTranscriptText();
  return (
    <a
      href={href}
      className="hover:text-foreground flex h-full shrink-0 items-center"
      title={t("run.openPage")}
      aria-label={t("run.openPage")}
    >
      <ExternalLinkIcon className="size-3.5" />
    </a>
  );
}

function RetryReadButton({ onRetry }: { onRetry: () => void }) {
  const { t } = useTranscriptText();
  return (
    <button type="button" className="shrink-0 text-xs underline" onClick={onRetry}>
      {t("transcript.retry")}
    </button>
  );
}

/**
 * What the run is at, then the failures below it. On one line with the name they give way before
 * it, the failures never; under it (`run-head.tsx`) they are a text that breaks between two figures.
 */
function RunFigures({ figures, failedBelow }: { figures: string[]; failedBelow: number }) {
  const { t } = useTranscriptText();
  return (
    <span className="text-muted-foreground block text-xs first-letter:uppercase @xl/run:contents">
      <span className="min-w-0 shrink-[999999] first-letter:uppercase @xl/run:truncate">
        {figures.length > 1
          ? figures.map((figure, index) => (
              <React.Fragment key={index}>
                {index > 0 ? " " : null}
                <span className="whitespace-nowrap">
                  {index < figures.length - 1 ? `${figure} ·` : figure}
                </span>
              </React.Fragment>
            ))
          : figures[0]}
      </span>{" "}
      {failedBelow > 0 ? (
        <span className="text-destructive shrink-0 whitespace-nowrap">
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
  aroundRunning,
  slot,
  breakout,
  agentGlyph,
}: NestedRunBlockProps) {
  const text = useTranscriptText();
  const { t } = text;
  const host = React.useContext(NestedRunHostContext);
  const ancestors = React.useContext(OpenRunsContext);
  const { runId, launchFailed } = call;
  const spaceId = call.spaceId ?? host?.spaceId ?? null;
  // A run launched inside this one is read in this run's space by default.
  const innerHost = React.useMemo(() => (host ? { ...host, spaceId } : null), [host, spaceId]);
  const looping = runId !== null && ancestors.includes(runId);
  const [innerOpen, setInnerOpen] = React.useState<Record<string, boolean>>({});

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
  const { reading, ended, inFlight } = useNestedRunReading({
    runId: opened && !looping ? runId : null,
    spaceId,
    host,
    goes,
  });
  usePublishedFiles(reading, slot?.onFilesPublished, { firstReadIsNews: true });
  const items = React.useMemo(
    () => nestedRunItems(reading.entries, reading.live, { running: inFlight }),
    [reading.entries, reading.live, inFlight],
  );
  const blocks = React.useMemo(() => transcriptBlocks(items, { fold: true }), [items]);
  const read = reading.status === "ready" || items.length > 0;

  const title =
    slot?.title ?? facts?.name ?? runCallLabel(item.arguments) ?? t("run.fallbackLabel");
  const summary = launchEnd
    ? [t(launchEnd)]
    : unreadable
      ? [t("run.noAccess")]
      : runSummary(text, {
          status,
          launching,
          running: inFlight,
          waiting: facts?.status === "pending",
          ended,
          facts,
          heldTools:
            shown && reading.status === "ready"
              ? items.filter((held) => held.kind === "tool").length
              : undefined,
        });
  const failedBelow = facts?.subRuns?.failed ?? 0;
  const failure =
    launchFailed || status === "failed" || status === "timeout"
      ? { label: launchFailed ? t("run.launchFailed") : t(`common:status.${status}`) }
      : undefined;
  const href =
    runId && spaceId && host?.runHref
      ? host.runHref({ runId, spaceId, ...(call.packageId ? { packageId: call.packageId } : {}) })
      : undefined;
  const link = href ? <RunPageLink href={href} /> : null;
  const name = (
    <span
      className={cn(
        "flex min-w-0 items-center gap-1.5 @max-xl/run:flex-col @max-xl/run:items-stretch @max-xl/run:gap-0",
        RUN_HEAD_STACK_CLASS,
      )}
    >
      <CallName label={title} running={inFlight} />
      {summary.length > 0 || failedBelow > 0 ? (
        <RunFigures figures={summary} failedBelow={failedBelow} />
      ) : null}
    </span>
  );
  const lead = slot?.lead === undefined ? <BotIcon aria-hidden /> : slot.lead;
  const trailing = slot?.trailing === undefined ? link : slot.trailing;
  const controls =
    trailing || failure ? (
      <>
        {trailing}
        {failure ? <FailedGlyph label={failure.label} /> : null}
      </>
    ) : null;
  const canOpen = runId !== null && host !== null && spaceId !== null && !unreadable;

  // A part of the run's lines held is no reading of it: the failure is said under them, with a retry.
  const readFailed = reading.status === "error";
  // What the rail says in place of the run's lines.
  const note = looping
    ? t("transcript.run.alreadyOpen")
    : reading.status === "missing"
      ? t("run.noAccess")
      : readFailed && items.length === 0
        ? t("transcript.run.unreadable")
        : !read
          ? t("transcript.run.loading")
          : items.length === 0
            ? t("transcript.run.empty")
            : null;

  const content = (
    <>
      <TranscriptBlocks
        blocks={blocks}
        open={innerOpen}
        onOpenChange={(id, next) => setInnerOpen((prev) => ({ ...prev, [id]: next }))}
        running={inFlight}
        agentGlyph={agentGlyph}
      />
      {readFailed ? (
        <ActivityLine lead={null} className="text-destructive">
          <ActivityLabel>{t("transcript.run.partial")}</ActivityLabel>
          <RetryReadButton onRetry={reading.retry} />
        </ActivityLine>
      ) : null}
    </>
  );

  return (
    <div
      {...slot?.root}
      className={cn(ACTIVITY_BLOCK_CLASS, slot?.root?.className)}
      data-run-id={runId ?? undefined}
    >
      {canOpen ? (
        <Collapsible open={shown} onOpenChange={onOpenChange}>
          <RunHead lead={lead} controls={controls}>
            <CollapsibleTrigger
              render={
                <ActivityTrigger className="@max-xl/run:h-auto @max-xl/run:grow @max-xl/run:items-start" />
              }
            >
              {name}
              <span className={RUN_HEAD_ROW_CLASS}>
                <ActivityChevron />
              </span>
            </CollapsibleTrigger>
          </RunHead>
          <CollapsibleContent className={ACTIVITY_CONTENT_CLASS}>
            <ActivityRail>
              {note !== null ? (
                <ActivityLine lead={null} className={readFailed ? "text-destructive" : undefined}>
                  <ActivityLabel>{note}</ActivityLabel>
                  {readFailed ? <RetryReadButton onRetry={reading.retry} /> : null}
                </ActivityLine>
              ) : (
                <OpenRunScope runId={runId}>
                  <NestedRunHostContext value={innerHost}>
                    {slot?.around ? slot.around(content) : content}
                  </NestedRunHostContext>
                </OpenRunScope>
              )}
            </ActivityRail>
          </CollapsibleContent>
        </Collapsible>
      ) : (
        <RunHead lead={lead} controls={controls}>
          {name}
        </RunHead>
      )}
      {slot?.under}
      {breakout}
    </div>
  );
}
