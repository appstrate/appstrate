// SPDX-License-Identifier: Apache-2.0

import type { RelatedRun } from "@appstrate/shared-types";
import type { TranscriptFilter } from "@appstrate/ui/transcript/rows";
import type { RunPanelTab } from "../../lib/run-panel";
import type { TraceOpening } from "../../lib/run-trace";
import type { Spend } from "../run-cost";
import type { OpenFile } from "../side-panel/file-page";
import { RunResultsView } from "./run-results-view";
import { RunSnapshotInspector, type TurnsDetail } from "./run-snapshot-inspector";
import { RunTrace } from "./run-trace";
import type { RunView } from "./use-run-view";

/** What one of a run's three tabs holds, on its page as in the chat. */
export function RunTab({
  tab,
  view,
  threadSpend,
  title,
  turnsDetail,
  trace,
  onSelectTab,
  onOpenLine,
  onOpenOutput,
  onOpenRun,
  onOpenFile,
}: {
  tab: RunPanelTab;
  view: RunView;
  /** What the thread shown beside it cost (`useThreadSpend`). */
  threadSpend?: Spend | null;
  /** The run's own. */
  title: string;
  turnsDetail: TurnsDetail;
  /** What the Trace opens on, afresh for another `key`, and its line whose page is `over` it, or was last. */
  trace: { key: string; opening: TraceOpening; over: string | null };
  /** Goes to another tab, the Trace on `filter`. */
  onSelectTab: (tab: RunPanelTab, filter?: TranscriptFilter) => void;
  onOpenLine: (id: string, among: string[] | undefined) => void;
  /** Opens the page of the call that recorded the output. Default: a link to it. */
  onOpenOutput?: (id: string) => void;
  /** Opens a run it launched, or the one it continues. Default: the run's page. */
  onOpenRun?: (run: Pick<RelatedRun, "id">) => void;
  onOpenFile: OpenFile;
}) {
  switch (tab) {
    case "overview":
      return (
        <RunSnapshotInspector
          view={view}
          threadSpend={threadSpend}
          turnsDetail={turnsDetail}
          onSelectTab={onSelectTab}
          onOpenRun={onOpenRun}
          onOpenFile={onOpenFile}
        />
      );
    case "results":
      return <RunResultsView view={view} onOpenFile={onOpenFile} onOpenLine={onOpenOutput} />;
    case "trace":
      return (
        <RunTrace
          key={trace.key}
          run={view.run}
          transcript={view.transcript}
          title={title}
          opening={trace.opening}
          over={trace.over}
          onOpenLine={onOpenLine}
          onOpenRun={onOpenRun}
          onOpenFile={onOpenFile}
        />
      );
  }
}
