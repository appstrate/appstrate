// SPDX-License-Identifier: Apache-2.0

import { useMemo, type ReactNode } from "react";
import { ExternalLinkIcon, SearchX } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { ACTIVE_RUN_STATUSES, type EnrichedRun } from "@appstrate/shared-types";
import { cn } from "@appstrate/ui/cn";
import { ArtifactAction } from "@appstrate/ui/components/artifact";
import { CopyButton } from "@appstrate/ui/components/copy-button";
import { JsonView } from "@appstrate/ui/transcript/json-view";
import { handsOverCalls } from "@appstrate/ui/transcript/run-call";
import { toolCallText, transcriptItems } from "@appstrate/ui/transcript/rows";
import type { TranscriptReading } from "@appstrate/ui/transcript/use-transcript";
import { useFiles } from "../../hooks/use-files";
import { useTraceLink } from "../../hooks/use-run-page-href";
import { useTranscriptWords } from "../../hooks/use-run-transcript";
import { formatDuration } from "../../lib/format-duration";
import { NO_PAGES, type RunPanelPage, type RunPanelTab } from "../../lib/run-panel";
import { entryLink } from "../../lib/run-trace";
import { shownRunStatus } from "../../lib/shown-run-status";
import { TextSkeleton } from "../loading-skeletons";
import { EmptyState } from "../page-states";
import { FilePage, type OpenFile } from "../side-panel/file-page";
import {
  PANEL_TEXT_CLASS,
  PanelPage,
  PanelPageTitle,
  type PanelNav,
} from "../side-panel/panel-page";
import { RunStatusBadge } from "../status-badge";
import { TranscriptReadError } from "../transcript-read-error";
import { RunActionDetail } from "./run-action-detail";
import { RunInput } from "./run-input";
import { RunPanelFrame } from "./run-panel-frame";
import type { RunPanel } from "./use-run-panel";

/**
 * The side panel of a run's page: its Overview, its Results and its Trace (`renderTab`), and the pages
 * over them. It says nothing of another run than the page's.
 */
export function RunSidePanel({
  panel,
  run,
  title,
  transcript,
  renderTab,
}: {
  panel: RunPanel;
  run: EnrichedRun;
  /** The page's own, for the enlarged panel that covers it. */
  title: string;
  transcript: TranscriptReading;
  renderTab: (tab: RunPanelTab) => ReactNode;
}) {
  const { state } = panel;
  return (
    <RunPanelFrame
      panel={panel}
      runId={run.id}
      subject={
        <>
          <span className="truncate">{title}</span>
          <RunStatusBadge status={shownRunStatus(run)} />
        </>
      }
      pages={state.pagesOf === run.id ? state.pages : NO_PAGES}
      renderPage={(page, nav) => (
        <RunPage
          page={page}
          nav={nav}
          run={run}
          title={title}
          transcript={transcript}
          onOpenFile={panel.openFile}
        />
      )}
      renderTab={renderTab}
    />
  );
}

interface PageProps {
  nav: PanelNav;
  run: EnrichedRun;
  title: string;
}

function RunPage({
  page,
  transcript,
  onOpenFile,
  ...props
}: PageProps & {
  page: RunPanelPage;
  transcript: TranscriptReading;
  onOpenFile: OpenFile;
}) {
  switch (page.kind) {
    case "file":
      return <FilePage file={page.file} nav={props.nav} />;
    case "input":
      return <InputPage onOpenFile={onOpenFile} {...props} />;
    case "action":
    case "line":
      return (
        <LinePage id={page.id} stored={page.kind === "line"} transcript={transcript} {...props} />
      );
  }
}

function InputPage({ nav, run, title, onOpenFile }: PageProps & { onOpenFile: OpenFile }) {
  const { t } = useTranslation("agents");
  const files = useFiles({ runId: run.id, limit: 100, enabled: run.file_counts.input > 0 });
  return (
    <PanelPage nav={nav}>
      <PanelPageTitle title={t("run.infoInput")}>{title}</PanelPageTitle>
      <div className={cn(PANEL_TEXT_CLASS, "p-4")}>
        <RunInput run={run} files={files} onOpenFile={onOpenFile} />
      </div>
    </PanelPage>
  );
}

/**
 * A line of the run's transcript: an action, what it was given and answered, else what is stored.
 * `stored`: opened from the Trace, it is copied from there; else it leads to its line in the Trace.
 */
function LinePage({
  id,
  stored,
  transcript,
  nav,
  run,
  title,
}: PageProps & { id: string; stored: boolean; transcript: TranscriptReading }) {
  const { t } = useTranslation("agents");
  const words = useTranscriptWords();
  const trace = useTraceLink();
  const { entries, live, status } = transcript;
  const running = (ACTIVE_RUN_STATUSES as ReadonlySet<string>).has(run.status);
  const handsOver = handsOverCalls(run);
  const item = useMemo(
    () => transcriptItems(entries, live, { running, handsOver }).find((each) => each.id === id),
    [entries, live, running, handsOver, id],
  );
  if (!item) {
    return (
      <PanelPage nav={nav}>
        <div className="p-4">
          {status === "loading" ? (
            <TextSkeleton lines={3} />
          ) : status === "error" ? (
            <TranscriptReadError
              error={transcript.error}
              onRetry={transcript.retry}
              retrying={transcript.retrying}
              partial={entries.length > 0}
            />
          ) : (
            <EmptyState compact icon={SearchX} message={t("log.noMatches")} />
          )}
        </div>
      </PanelPage>
    );
  }
  const action = item.kind === "tool" ? item : undefined;
  const entry = entries.find((each) => each.id === item.entryId);
  const href = !stored && action && trace(run, action);
  const duration = action?.response?.duration_ms;
  const named = action && toolCallText(action, words.t);
  return (
    <PanelPage
      nav={nav}
      actions={
        href && (
          <ArtifactAction
            icon={ExternalLinkIcon}
            label={t("run.viewInTrace")}
            render={<Link to={href} />}
          />
        )
      }
    >
      <PanelPageTitle
        title={
          named ? [named.label, named.idText].filter(Boolean).join(" · ") : t("log.inspectorTitle")
        }
      >
        {[title, duration === undefined ? null : formatDuration(duration)]
          .filter(Boolean)
          .join(" · ")}
      </PanelPageTitle>
      <div className={cn(PANEL_TEXT_CLASS, "flex flex-col gap-4 p-4")}>
        {stored && entry && (
          <div className="flex flex-wrap items-center gap-2">
            <CopyButton
              variant="text"
              label={t("log.copyEntry")}
              value={JSON.stringify(entry, null, 2)}
            />
            <CopyButton
              variant="text"
              label={t("log.copyLink")}
              getValue={() =>
                window.location.origin +
                entryLink(window.location.pathname, entry.id, action?.callId)
              }
            />
          </div>
        )}
        {action ? (
          <RunActionDetail run={run} action={action} />
        ) : (
          entry && <JsonView value={entry} />
        )}
      </div>
    </PanelPage>
  );
}
