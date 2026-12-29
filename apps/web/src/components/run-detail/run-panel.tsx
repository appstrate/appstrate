// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import type { EnrichedRun } from "@appstrate/shared-types";
import { NO_PAGES } from "../../lib/run-panel";
import { shownRunStatus } from "../../lib/shown-run-status";
import { FilePage } from "../side-panel/file-page";
import { RunStatusBadge } from "../status-badge";
import { RunLinePage } from "./line-page";
import { RunPanelFrame } from "./run-panel-frame";
import type { RunPanel } from "./use-run-panel";

/** The side panel of a run's page: its shown tab (`children`) and the pages over it, of that run alone. */
export function RunSidePanel({
  panel,
  run,
  title,
  children,
}: {
  panel: RunPanel;
  run: EnrichedRun;
  /** The page's own, for the enlarged panel that covers it. */
  title: string;
  children: ReactNode;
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
      renderPage={(page, nav) =>
        page.kind === "file" ? (
          <FilePage file={page.file} nav={nav} />
        ) : (
          <RunLinePage
            id={page.id}
            among={page.among}
            nav={nav}
            run={run}
            title={title}
            overTrace={panel.tab === "trace"}
            onOpenFile={(file) =>
              panel.dispatch({ type: "open-page", page: { kind: "file", file } })
            }
            onTurn={(id) => panel.dispatch({ type: "turn-page", page: { ...page, id } })}
          />
        )
      }
    >
      {children}
    </RunPanelFrame>
  );
}
