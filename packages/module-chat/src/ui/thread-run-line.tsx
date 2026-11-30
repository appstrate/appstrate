// SPDX-License-Identifier: Apache-2.0

/**
 * A run in the thread, read like an activity group: a header line and the run's messages under a
 * rail. Rendered for every run-launch call (`runAgent` / `runInline` / `run_and_wait`) from the
 * moment it starts, before the run id is known. No box: the thread names, the context panel
 * details (status, duration, integrations, space, result, error).
 *
 * The header holds the agent's name (shimmering while in flight), its glyph in the group's glyph
 * stack, a chevron and the run page's link. It leads with the spark only while it holds the
 * turn's status region (`holdsTurnStatus`); otherwise the name sits on the column's edge.
 *
 * The name toggles the disclosure: open while the run is in flight, whatever the activity
 * preference (an agent's messages are meant for the reader), folded once it settles; the reader's
 * click wins for good. With nothing to unfold (no message, no outcome yet) the header is a plain
 * line, its name a button opening the run in the panel; it becomes the disclosure once, never
 * back. A launch that failed before any run existed is the same disclosure, folded. A run that
 * failed or timed out, its launch included, ends its header with the cross; a cancelled one does
 * not.
 *
 * Under the header, outside the disclosure: the notice for a run the reader cannot read, the run's
 * file chips and the notice of a truncated file list. A visually hidden status region announces
 * the settled outcome, never the streaming log.
 */

import * as React from "react";
import { ExternalLinkIcon } from "lucide-react";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@appstrate/ui/components/collapsible";
import { runReadAccess, useRunLogStream } from "./use-run-log-stream.ts";
import { useCanIn, useChatHost } from "./runtime-context.ts";
import { REVEAL_RING_CLASS, useRevealAnchor } from "./reveal-tool-call.ts";
import {
  autoPresentFile,
  buildRunPageHref,
  isRunAutoPresentEligible,
  isTerminalStatus,
  mergeRunFiles,
  publishedFilesFromLogs,
  runOutcomeLineKey,
  runStatusLineKey,
  runSteps,
  shouldDisclose,
  visibleLogEntries,
  type ChatRunFile,
  type RunSteps,
} from "./run-events.ts";
import type { RunStatus } from "@appstrate/core/run-status";
import { FileAttachment } from "./file-attachment.tsx";
import type { ToolPhase } from "./tool-result.ts";
import { AgentGlyph } from "./agent-glyph.tsx";
import { GlyphStack } from "./subject-glyph.tsx";
import { ThinkingStatus } from "./reasoning.tsx";
import { useKnownAgent } from "./use-chat-commands.ts";
import {
  ACTIVITY_CONTENT_CLASS,
  ActivityChevron,
  ActivityLabel,
  ActivityLine,
  ActivityRail,
  ActivityTrigger,
  FailedGlyph,
} from "./activity-line.tsx";
import { CallLine, CallName } from "./call-step.tsx";

/** What sits under the header, outside the disclosure, on the column's edge. */
const UNDER_HEADER_CLASS = "pb-1.5";

/**
 * Row of file attachments surfaced under a run's header — the same unified renderer the thread
 * uses for sent attachments. Clicking a file opens the host's viewer.
 */
function FileChips({ files, spaceId }: { files: ChatRunFile[]; spaceId?: string }) {
  if (files.length === 0) return null;
  return (
    <div className={`flex flex-wrap gap-1.5 ${UNDER_HEADER_CLASS}`}>
      {files.map((file) => (
        <FileAttachment
          key={file.id}
          file={{ id: file.id, name: file.name, mime: file.mime, spaceId }}
        />
      ))}
    </div>
  );
}

/** A step's words: a button opening the run (or its call), plain text without an opener. */
function StepLabel({ onOpen, children }: { onOpen?: (() => void) | undefined; children: string }) {
  const label = <ActivityLabel>{children}</ActivityLabel>;
  return onOpen ? <ActivityTrigger onClick={onOpen}>{label}</ActivityTrigger> : label;
}

/** The run's lines under the rail, each opening `onOpen` when there is one. */
export function RunStepLines({
  steps,
  onOpen,
}: {
  steps: RunSteps;
  onOpen?: (() => void) | undefined;
}) {
  const { t } = useChatHost();
  const { earlier, messages, outcome } = steps;
  return (
    <ActivityRail>
      {earlier > 0 ? (
        <ActivityLine key="earlier" lead={null}>
          <StepLabel onOpen={onOpen}>{t("run.earlierMessages", { count: earlier })}</StepLabel>
        </ActivityLine>
      ) : null}
      {/* Keyed by slot, not message id: once the window is full a new message shifts the rows in
          place instead of unmounting the oldest and mounting the newest, so the rail's height
          stays steady. */}
      {messages.map((message, slot) => (
        <ActivityLine key={slot} lead={null}>
          <StepLabel onOpen={onOpen}>{message.text}</StepLabel>
          {message.error ? <FailedGlyph label={t("run.logError")} /> : null}
        </ActivityLine>
      ))}
      {outcome ? (
        <ActivityLine key="outcome" lead={null}>
          <StepLabel onOpen={onOpen}>{t(runOutcomeLineKey(outcome))}</StepLabel>
          {/* The words say the failure: the cross is decorative. */}
          {outcome === "cancelled" ? null : <FailedGlyph />}
        </ActivityLine>
      ) : null}
    </ActivityRail>
  );
}

/** The header as a disclosure: open while in flight, whatever the reader's activity preference. */
export function RunDisclosure({
  inFlight,
  lead,
  name,
  link,
  failure,
  children,
}: {
  inFlight: boolean;
  lead: React.ReactNode;
  name: React.ReactNode;
  link: React.ReactNode;
  /** The run failed: the cross ends the header, folded or not. */
  failure?: { label: string } | undefined;
  children: React.ReactNode;
}) {
  const [readerOpen, setReaderOpen] = React.useState<boolean | null>(null);
  return (
    <Collapsible open={readerOpen ?? inFlight} onOpenChange={setReaderOpen}>
      <CallLine
        lead={lead}
        control={
          <CollapsibleTrigger render={<ActivityTrigger />}>
            {name}
            <ActivityChevron />
          </CollapsibleTrigger>
        }
        trailing={link}
        failure={failure}
      />
      <CollapsibleContent className={ACTIVITY_CONTENT_CLASS}>{children}</CollapsibleContent>
    </Collapsible>
  );
}

export function ThreadRunLine({
  toolCallId,
  runId,
  initialStatus,
  agentLabel,
  initialPackageId,
  spaceId,
  initialFiles,
  phase,
  holdsTurnStatus = false,
}: {
  /** The call the line stands for, when the context panel reveals it by this line. */
  toolCallId?: string | undefined;
  runId: string | undefined;
  initialStatus?: string;
  agentLabel?: string;
  initialPackageId?: string;
  /** The space the call acted in (stamped on every acting call): the run is read there. */
  spaceId?: string;
  /**
   * Files from the persisted tool result — survive reload; merged with the live
   * and authoritative lists. MUST be referentially stable across renders: a
   * fresh array here defeats the `files` memo, makes `autoPresented` a new
   * object, and re-fires the auto-present effect. The caller
   * (`RunLaunchLine` in `tool-uis.tsx`) memoizes it for that reason — its own
   * renders are driven by assistant-ui, once per stream chunk.
   */
  initialFiles?: ChatRunFile[];
  phase: ToolPhase;
  /** The turn's status region is this header's (`runLineHoldsTurnStatus`): lead with the spark. */
  holdsTurnStatus?: boolean;
}) {
  const anchor = useRevealAnchor(toolCallId, runId);
  const canIn = useCanIn();
  const { logs, status, packageId, producedFiles, producedFilesTruncated, sweepDone, runDenied } =
    useRunLogStream(
      runId,
      initialStatus,
      initialPackageId,
      spaceId,
      runReadAccess((permission) => canIn(spaceId, permission)),
    );

  // Files: the persisted tool-result list (reload-safe), the frames that arrive
  // live over the log stream (`file.published` — chips appear the moment an
  // agent publishes), and the authoritative `/api/files` read the hook performs
  // once the run is terminal. All three hold only files the run PRODUCED — the
  // population the rule counts — and they are UNIONED: the authoritative read
  // comes last so its full metadata wins, but it can never remove a chip the
  // log frames already showed.
  const files = React.useMemo(
    () =>
      mergeRunFiles(mergeRunFiles(initialFiles ?? [], publishedFilesFromLogs(logs)), producedFiles),
    [initialFiles, logs, producedFiles],
  );
  // `useRunLogStream` seeds `status` from `initialStatus` at mount only: a launch result that turns
  // terminal later, on the same run id, reaches the line through the prop.
  const effectiveStatus =
    status ?? (isTerminalStatus(initialStatus) ? (initialStatus as RunStatus) : undefined);

  // Memoized: this line lives inside the streaming thread, so it re-renders on every chunk, and
  // the filter walks the whole log array.
  const launchFailed = !runId && phase === "error";
  const steps = React.useMemo(
    () => runSteps(visibleLogEntries(logs), effectiveStatus, launchFailed),
    [logs, effectiveStatus, launchFailed],
  );
  const { openFile, openThreadItem, t, linkInSpace } = useChatHost();
  // A line that mounted already complete belongs to history: never let N old
  // runs fight over the panel. A line mounted for a live call presents through
  // the exact same host opener as a direct file click.
  const [autoPresentEligible] = React.useState(() =>
    isRunAutoPresentEligible(phase, initialStatus),
  );
  // The whole rule, derived from what the run produced (see `autoPresentFile`).
  const autoPresented = React.useMemo(
    () => autoPresentFile({ files, status: effectiveStatus, sweepDone }),
    [files, effectiveStatus, sweepDone],
  );
  // Fires AT MOST ONCE per line. A file published after the panel already
  // opened does not close it, swap it, or re-open anything: the user is reading
  // what they were handed, and the newcomer is one click away in the chips row.
  const hasAutoPresented = React.useRef(false);
  React.useEffect(() => {
    if (!autoPresentEligible || !runId || !autoPresented) return;
    if (hasAutoPresented.current) return;
    hasAutoPresented.current = true;
    openFile({ id: autoPresented.id, name: autoPresented.name, ...(spaceId && { spaceId }) });
  }, [autoPresentEligible, openFile, autoPresented, runId, spaceId]);

  const terminal = isTerminalStatus(effectiveStatus);
  // Without a run read nothing will ever report on a live run: say so rather than shimmering
  // forever, and offer no link to a page that 403s.
  const denied = !!runId && runDenied && !terminal;
  const inFlight = !terminal && !launchFailed && !denied;
  const readable = !!runId && !runDenied;
  // The disclosure opens on a status the server reported (`status`), never on the persisted
  // launch result's transient `pending`: a reloaded history would flash open, then fold.
  const liveConfirmed = inFlight && status !== undefined;
  // A failed or timed-out run (or launch) ends its header with the cross, so a folded failure
  // shows at a glance; a cancellation is a stop, not a failure.
  const failure =
    steps.outcome && steps.outcome !== "cancelled"
      ? { label: t(runOutcomeLineKey(steps.outcome)) }
      : undefined;
  // The settled outcome, announced once: never the streaming log.
  const announcement = terminal
    ? t(runStatusLineKey(effectiveStatus))
    : launchFailed
      ? t("run.launchFailed")
      : denied
        ? t("run.noAccess")
        : "";
  // The run's page in the space its call named (`linkInSpace` names it only when it is not the
  // working one).
  const runPath = runId && !runDenied ? buildRunPageHref(packageId, runId) : undefined;
  const runHref = runPath ? linkInSpace(runPath, spaceId) : undefined;
  const agent = useKnownAgent(packageId ? { packageId, spaceId } : undefined);
  const label = agent?.title ?? agentLabel ?? t("run.fallbackLabel");
  // The name, then the agent's glyph where a group stacks its subjects.
  const name = (
    <>
      <CallName label={label} running={inFlight} />
      <GlyphStack
        items={[
          { key: "agent", node: <AgentGlyph agent={agent} label={label} className="size-3.5" /> },
        ]}
      />
    </>
  );
  const lead = holdsTurnStatus ? <ThinkingStatus label={label} /> : null;
  const link = runHref ? (
    <a
      href={runHref}
      className="hover:text-foreground flex h-full shrink-0 items-center"
      title={t("run.openPage")}
      aria-label={t("run.openPage")}
    >
      <ExternalLinkIcon className="size-3.5" />
    </a>
  ) : null;
  // What the line opens in the panel: the run, else the call that failed to launch one (and why,
  // in the Tools tab); nothing for a run the reader cannot read or a call drawn in a group.
  const open =
    runId && !runDenied
      ? () => openThreadItem({ kind: "run", id: runId })
      : launchFailed && toolCallId
        ? () => openThreadItem({ kind: "call", id: toolCallId })
        : undefined;

  // The plain line becomes the disclosure once, never back, whatever `steps` or `readable` do next.
  const [disclosed, setDisclosed] = React.useState(false);
  if (!disclosed && shouldDisclose(steps, readable, launchFailed)) setDisclosed(true);

  return (
    <div {...anchor} className={`rounded-sm ${REVEAL_RING_CLASS}`}>
      {disclosed ? (
        <RunDisclosure
          inFlight={liveConfirmed}
          lead={lead}
          name={name}
          link={link}
          failure={failure}
        >
          <RunStepLines steps={steps} onOpen={open} />
        </RunDisclosure>
      ) : (
        <CallLine
          lead={lead}
          control={open ? <ActivityTrigger onClick={open}>{name}</ActivityTrigger> : name}
          trailing={link}
          failure={failure}
        />
      )}
      {denied ? (
        <p className={`text-muted-foreground text-xs ${UNDER_HEADER_CLASS}`}>{t("run.noAccess")}</p>
      ) : null}
      <span role="status" className="sr-only">
        {announcement}
      </span>
      {/* The authoritative read is one page of at most 100 rows and this line does not page; a
          run that produced more says so rather than showing a silently short list. */}
      <FileChips files={files} spaceId={spaceId} />
      {producedFilesTruncated ? (
        <p className={`text-muted-foreground text-xs ${UNDER_HEADER_CLASS}`}>
          {t("run.filesTruncated")}
        </p>
      ) : null}
    </div>
  );
}
