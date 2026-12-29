// SPDX-License-Identifier: Apache-2.0

import type { TranscriptFilter } from "@appstrate/ui/transcript/rows";
import type { TreeRun } from "../../hooks/use-run-tree";
import type { RunPanelTab } from "../../lib/run-panel";
import type { TraceOpening } from "../../lib/run-trace";
import type { OpenFile } from "../side-panel/file-page";
import { RunResultsView } from "./run-results-view";
import { RunSnapshotInspector, type TurnsDetail } from "./run-snapshot-inspector";
import { RunTrace } from "./run-trace";
import type { LeftLine } from "./trace-view";
import type { RunView } from "./use-run-view";

/** What one of a run's three tabs holds, on its page as in the chat. */
export function RunTab({
  tab,
  view,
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
  turnsDetail: TurnsDetail;
  /** What the Trace opens on, afresh for another `key`. */
  trace: { key: string; opening: TraceOpening; left: LeftLine };
  /** Goes to another tab, the Trace on `filter`. */
  onSelectTab: (tab: RunPanelTab, filter?: TranscriptFilter) => void;
  onOpenLine: (id: string, among: string[] | undefined) => void;
  /** Opens the page of the call that recorded the output. Default: a link to it. */
  onOpenOutput?: (id: string) => void;
  /** Opens a run it launched, whose link keeps the address. Default: the run's page. */
  onOpenRun?: (run: TreeRun) => void;
  onOpenFile: OpenFile;
}) {
  const { run, transcript, launched } = view;
  const transcriptLoading = transcript.status === "loading";
  switch (tab) {
    case "overview":
      return (
        <RunSnapshotInspector
          run={run}
          turns={view.turnRows}
          counts={view.counts}
          below={view.below}
          mcpLaunches={launched && launched.mcpRuns}
          externalResults={view.externalResults}
          structuredOutput={view.output}
          memoryChangeCount={view.memoryCount}
          transcriptLoading={transcriptLoading}
          memoryLoading={view.memoryLoading}
          modelFallback={view.modelFallback}
          errorReason={view.errorReason}
          turnsDetail={turnsDetail}
          onOpenTrace={(filter) => onSelectTab("trace", filter)}
          onOpenResults={() => onSelectTab("results")}
          onOpenRun={onOpenRun}
          onOpenFile={onOpenFile}
        />
      );
    case "results":
      return (
        <RunResultsView
          run={run}
          packageId={run.packageId}
          output={view.output}
          outputCall={view.outputCall}
          hasRunMemory={view.memoryCount > 0}
          isRunning={view.running}
          handedOver={view.handedOver}
          outputLoading={transcriptLoading}
          memoryLoading={view.memoryLoading}
          onOpenFile={onOpenFile}
          onOpenLine={onOpenOutput}
        />
      );
    case "trace":
      return (
        <RunTrace
          key={trace.key}
          run={run}
          transcript={transcript}
          opening={trace.opening}
          left={trace.left}
          onOpenLine={onOpenLine}
          onOpenFile={onOpenFile}
        />
      );
  }
}
