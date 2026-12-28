// SPDX-License-Identifier: Apache-2.0

import { useEffect, useMemo, useState, type ReactNode } from "react";
import { ExternalLinkIcon, SearchX } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { ACTIVE_RUN_STATUSES, type EnrichedRun } from "@appstrate/shared-types";
import { ArtifactAction } from "@appstrate/ui/components/artifact";
import { CopyButton } from "@appstrate/ui/components/copy-button";
import { LOCAL_STORAGE_KEYS } from "@appstrate/ui/local-storage";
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
import { PanelContent } from "../side-panel/panel-content";
import { PanelPage, PanelPageTitle, type PanelNav } from "../side-panel/panel-page";
import { createPanelWidth } from "../side-panel/panel-width";
import { SidePanel } from "../side-panel/side-panel";
import { SidePanelToggle } from "../side-panel/side-panel-toggle";
import { RunStatusBadge } from "../status-badge";
import { TranscriptReadError } from "../transcript-read-error";
import { RunActionDetail } from "./run-action-detail";
import { RunInput } from "./run-input";
import type { RunPanel } from "./use-run-panel";

const RUN_PANEL_ID = "run-panel";

const PANEL_WIDTH = createPanelWidth(LOCAL_STORAGE_KEYS.runPanelWidth, 440);

/** The header's button for the closed panel. */
export function RunPanelToggle({ panel }: { panel: RunPanel }) {
  const { t } = useTranslation("agents");
  return (
    <SidePanelToggle
      panelId={RUN_PANEL_ID}
      open={panel.state.open}
      label={t("run.panel.show")}
      onOpen={() => panel.setOpen(true)}
    />
  );
}

/** `open`, then the time the panel takes to slide out: past it nothing of it is drawn, nor read. */
function useDrawn(open: boolean): boolean {
  const [drawn, setDrawn] = useState(open);
  if (open && !drawn) setDrawn(true);
  useEffect(() => {
    if (open || !drawn) return;
    const gone = setTimeout(() => setDrawn(false), 250);
    return () => clearTimeout(gone);
  }, [open, drawn]);
  return open || drawn;
}

/**
 * The side panel of a run's page: its Overview, its Results and its Trace (`renderTab`), and the pages
 * over them. It says nothing of another run than the page's, and reads nothing while it is closed.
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
  const { t } = useTranslation("agents");
  const { state, dispatch, tab } = panel;
  const drawn = useDrawn(state.open);
  const label = t("run.panel.label");
  return (
    <SidePanel
      id={RUN_PANEL_ID}
      label={label}
      open={state.open}
      onOpenChange={panel.setOpen}
      enlarged={state.enlarged}
      onEnlargedChange={panel.setEnlarged}
      subject={
        <>
          <span className="truncate">{title}</span>
          <RunStatusBadge status={shownRunStatus(run)} />
        </>
      }
      width={PANEL_WIDTH}
    >
      <PanelContent
        label={label}
        tabs={[
          { id: "overview", label: t("run.tabOverview") },
          { id: "results", label: t("run.tabResults") },
          { id: "trace", label: t("run.tabTrace"), wide: true },
        ]}
        tab={tab}
        onTabChange={(next) => panel.selectTab(next)}
        pages={drawn && state.pagesOf === run.id ? state.pages : NO_PAGES}
        pageKey={(page) =>
          page.kind === "file" ? `file:${page.file.id}` : "id" in page ? page.id : page.kind
        }
        renderPage={(page, { nav }) => (
          <RunPage
            page={page}
            nav={nav}
            run={run}
            title={title}
            transcript={transcript}
            onOpenFile={(file) => dispatch({ type: "open-page", page: { kind: "file", file } })}
          />
        )}
        onBack={() => dispatch({ type: "back" })}
      >
        {drawn && renderTab(tab)}
      </PanelContent>
    </SidePanel>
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
      <div className="p-4">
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
            type={undefined}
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
      <div className="flex flex-col gap-4 p-4">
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
