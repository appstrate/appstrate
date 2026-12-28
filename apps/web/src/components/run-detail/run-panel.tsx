// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import type { EnrichedRun } from "@appstrate/shared-types";
import type { TranscriptReading } from "@appstrate/ui/transcript/use-transcript";
import { NO_PAGES, type RunPanelPage, type RunPanelTab } from "../../lib/run-panel";
import { shownRunStatus } from "../../lib/shown-run-status";
import { FilePage } from "../side-panel/file-page";
import type { PanelNav } from "../side-panel/panel-page";
import { RunStatusBadge } from "../status-badge";
import { RunLinePage } from "./line-page";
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
          onTurn={(id) => panel.dispatch({ type: "turn-page", id })}
        />
      )}
      renderTab={renderTab}
    />
  );
}

function RunPage({
  page,
  onTurn,
  ...of
}: {
  page: RunPanelPage;
  nav: PanelNav;
  run: EnrichedRun;
  title: string;
  transcript: TranscriptReading;
  /** Has the page of a line give its place to that of line `id`. */
  onTurn: (id: string) => void;
}) {
  switch (page.kind) {
    case "file":
      return <FilePage file={page.file} nav={of.nav} />;
    case "action":
      return <RunLinePage id={page.id} {...of} />;
    case "line":
      return <RunLinePage id={page.id} turn={{ among: page.among, onTurn }} {...of} />;
  }
}
