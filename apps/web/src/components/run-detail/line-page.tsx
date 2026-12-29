// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { ChevronLeftIcon, ChevronRightIcon, SearchX } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import type { EnrichedRun } from "@appstrate/shared-types";
import { cn } from "@appstrate/ui/cn";
import { ArtifactAction } from "@appstrate/ui/components/artifact";
import { CopyButton } from "@appstrate/ui/components/copy-button";
import { InstructionsText } from "@appstrate/ui/transcript/instructions-block";
import { JsonView } from "@appstrate/ui/transcript/json-view";
import { MessageText } from "@appstrate/ui/transcript/message-block";
import { ReasoningText } from "@appstrate/ui/transcript/reasoning-block";
import type { TranscriptItem } from "@appstrate/ui/transcript/rows";
import { TranscriptMarkdownContext } from "@appstrate/ui/transcript/transcript-markdown";
import { TranscriptTextContext } from "@appstrate/ui/transcript/transcript-text";
import type { TranscriptReading } from "@appstrate/ui/transcript/use-transcript";
import { ReadSpaceProvider } from "../../hooks/read-space";
import { useFiles } from "../../hooks/use-files";
import { useTraceLink } from "../../hooks/use-run-page-href";
import {
  useRunItems,
  useRunTranscriptIn,
  useTranscriptWords,
} from "../../hooks/use-run-transcript";
import { useRun } from "../../hooks/use-runs";
import { formatDuration } from "../../lib/format-duration";
import { INPUT_LINE, inputCount, lineAt, lineIds, lineTitle } from "../../lib/run-trace";
import { TextSkeleton } from "../loading-skeletons";
import { EmptyState } from "../page-states";
import type { OpenFile } from "../side-panel/file-page";
import {
  PANEL_TEXT_CLASS,
  PanelPage,
  PanelPageTitle,
  type PanelNav,
} from "../side-panel/panel-page";
import { traceMarkdown } from "../transcript-markdown";
import { TranscriptReadError } from "../transcript-read-error";
import { RunActionDetail } from "./run-action-detail";
import { RunInput } from "./run-input";

/** « 9 / 31 »: from a line to the one before or after it. An arrow with nowhere to go keeps the focus. */
function LineSteps({
  ids,
  shown,
  onTurn,
}: {
  ids: readonly string[];
  shown: string;
  onTurn: (id: string) => void;
}) {
  const { t } = useTranslation("agents");
  const at = ids.indexOf(shown);
  if (at === -1 || ids.length < 2) return null;
  const step = (icon: typeof ChevronLeftIcon, label: string, to: string | undefined) => (
    <ArtifactAction
      icon={icon}
      label={label}
      className="aria-disabled:opacity-50"
      aria-disabled={to === undefined || undefined}
      onClick={() => to !== undefined && onTurn(to)}
    />
  );
  return (
    <div
      role="group"
      aria-label={t("log.linePosition", { at: at + 1, total: ids.length })}
      className="text-muted-foreground flex items-center text-xs"
    >
      {step(ChevronLeftIcon, t("log.previousLine"), ids[at - 1])}
      <span className="px-1 whitespace-nowrap tabular-nums" aria-hidden>
        {at + 1} / {ids.length}
      </span>
      {step(ChevronRightIcon, t("log.nextLine"), ids[at + 1])}
    </div>
  );
}

/** What a line that is no call holds: its text as the model wrote it or was sent it, else its entry. */
function LineContent({
  item,
  entry,
}: {
  item: TranscriptItem;
  entry: PublicTranscriptEntry | undefined;
}) {
  if (item.kind === "reasoning") return <ReasoningText item={item} />;
  if (item.kind !== "message") return entry && <JsonView value={entry} />;
  return item.role === "assistant" ? <MessageText item={item} /> : <InstructionsText item={item} />;
}

/**
 * A line of a transcript: an action, what it was given and answered, else {@link LineContent}. A page
 * over its Trace, or with no `nav` beside it.
 */
export function LinePage({
  nav,
  item,
  run,
  items,
  facts,
  actions,
  turn,
  entry,
  link,
  children,
}: {
  nav: PanelNav | null;
  item: TranscriptItem;
  /** The run it is a line of; its space is null while it is not known. */
  run: { id: string; spaceId: string | null };
  /** All of that run's. */
  items: readonly TranscriptItem[];
  /** What places it, before its duration; one still to be known is left out. */
  facts: readonly (string | null | undefined)[];
  actions?: ReactNode;
  /** It leads to the others of `among`. */
  turn: { among: readonly string[]; onTurn: (id: string) => void };
  /** Copied from here. */
  entry?: PublicTranscriptEntry | undefined;
  /** Its address in the Trace of its run, copied beside the entry. */
  link?: string | undefined;
  /** Under its title, edge to edge. */
  children?: ReactNode;
}) {
  const { t } = useTranslation(["agents", "common"]);
  const words = useTranscriptWords();
  const action = item.kind === "tool" ? item : undefined;
  const duration = action?.response?.duration_ms;
  const lasted = duration === undefined ? null : formatDuration(duration);
  return (
    <PanelPage
      nav={nav}
      subject={item.id}
      actions={
        <>
          {actions}
          <LineSteps ids={turn.among} shown={item.id} onTurn={turn.onTurn} />
        </>
      }
      title={
        <PanelPageTitle title={lineTitle(item, words.t)}>
          {[...facts, action?.state === "running" ? t("common:status.running") : lasted]
            .filter(Boolean)
            .join(" · ")}
        </PanelPageTitle>
      }
    >
      {children}
      <div className={cn(PANEL_TEXT_CLASS, "flex flex-col gap-4 p-4")}>
        {entry && (
          <div className="flex flex-wrap items-center gap-2">
            <CopyButton
              variant="text"
              label={t("log.copyEntry")}
              value={JSON.stringify(entry, null, 2)}
            />
            {link && (
              <CopyButton
                variant="text"
                label={t("log.copyLink")}
                getValue={() => window.location.origin + link}
              />
            )}
          </div>
        )}
        {action ? (
          <RunActionDetail run={run} action={action} items={items} />
        ) : (
          <TranscriptTextContext value={words}>
            <TranscriptMarkdownContext value={traceMarkdown}>
              <LineContent item={item} entry={entry} />
            </TranscriptMarkdownContext>
          </TranscriptTextContext>
        )}
      </div>
    </PanelPage>
  );
}

/** The page of a line that is not at hand: it is still read, could not be, or is not in the Trace. */
export function MissingLinePage({
  nav,
  waits,
  failure,
}: {
  nav: PanelNav | null;
  waits: boolean;
  failure: Pick<TranscriptReading, "error" | "retry" | "retrying"> | null;
}) {
  const { t } = useTranslation("agents");
  return (
    <PanelPage nav={nav}>
      <div className="p-4">
        {failure ? (
          <TranscriptReadError
            error={failure.error}
            retry={failure.retry}
            retrying={failure.retrying}
            compact
          />
        ) : waits ? (
          <TextSkeleton lines={3} />
        ) : (
          <EmptyState compact icon={SearchX} message={t("log.unknownLine")} />
        )}
      </div>
    </PanelPage>
  );
}

/** What a run was launched with, field by field. */
function RunInputPage({
  nav,
  run,
  title,
  steps,
  onOpenFile,
}: {
  nav: PanelNav | null;
  run: EnrichedRun;
  title: string;
  steps: ReactNode;
  onOpenFile: OpenFile;
}) {
  const { t } = useTranslation("agents");
  const files = useFiles({ runId: run.id, limit: 100, enabled: run.file_counts.input > 0 });
  return (
    <PanelPage
      nav={nav}
      actions={steps}
      title={
        <PanelPageTitle title={t("run.thread.input", { count: inputCount(run) })}>
          {title}
        </PanelPageTitle>
      }
    >
      <div className={cn(PANEL_TEXT_CLASS, "p-4")}>
        <RunInput run={run} files={files} onOpenFile={onOpenFile} />
      </div>
    </PanelPage>
  );
}

/** Line `id` of a run's Trace: {@link LinePage}, or what the run was launched with. */
export function RunLinePage({
  nav,
  run,
  title,
  id,
  among,
  onTurn,
  onOpenFile,
}: {
  nav: PanelNav | null;
  run: Pick<EnrichedRun, "id" | "spaceId" | "packageId" | "status">;
  /** The run's own. */
  title: string;
  id: string;
  /** The lines it leads to; all of the run's by default. */
  among: readonly string[] | undefined;
  onTurn: (id: string) => void;
  onOpenFile: OpenFile;
}) {
  const trace = useTraceLink();
  const transcript = useRunTranscriptIn(run);
  const { entries, live, status } = transcript;
  const items = useRunItems(run, entries, live);
  // Read where its Trace has read it already.
  const { data: read } = useRun(run.id, { inSpace: run.spaceId });
  const input = read && inputCount(read) > 0 ? [INPUT_LINE] : [];
  const turn = { among: among ?? [...input, ...lineIds(items)], onTurn };
  if (id === INPUT_LINE) {
    if (!read) return <MissingLinePage nav={nav} waits failure={null} />;
    return (
      <ReadSpaceProvider spaceId={run.spaceId}>
        <RunInputPage
          nav={nav}
          run={read}
          title={title}
          steps={<LineSteps ids={turn.among} shown={id} onTurn={onTurn} />}
          onOpenFile={onOpenFile}
        />
      </ReadSpaceProvider>
    );
  }
  const item = lineAt(items, id);
  if (!item) {
    return (
      <MissingLinePage
        nav={nav}
        waits={status === "loading"}
        failure={status === "error" ? transcript : null}
      />
    );
  }
  return (
    <LinePage
      nav={nav}
      item={item}
      run={run}
      items={items}
      facts={[title]}
      turn={turn}
      entry={entries.find((each) => each.id === item.entryId)}
      link={trace(run, item)}
    />
  );
}
