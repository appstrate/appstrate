// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { LOCAL_STORAGE_KEYS } from "@appstrate/ui/local-storage";
import {
  NO_PAGES,
  type RunPanelPage,
  type RunPanelState,
  type RunPanelTab,
} from "../../lib/run-panel";
import { PanelContent } from "../side-panel/panel-content";
import type { PanelNav } from "../side-panel/panel-page";
import { createPanelWidth } from "../side-panel/panel-width";
import { SidePanel } from "../side-panel/side-panel";
import { SidePanelToggle } from "../side-panel/side-panel-toggle";
import type { RunPanel } from "./use-run-panel";

const RUN_PANEL_ID = "run-panel";

const PANEL_WIDTH = createPanelWidth(LOCAL_STORAGE_KEYS.runPanelWidth, 440);

/** The lines of a Trace turn from one to the next. */
const pageKey = (page: RunPanelPage) =>
  page.kind === "file" ? `file:${page.file.id}` : page.kind === "line" ? page.kind : page.id;

/** The header's button for the closed panel. */
export function RunPanelToggle({ panel }: { panel: RunPanel }) {
  const { t } = useTranslation("agents");
  return (
    <SidePanelToggle
      panelId={RUN_PANEL_ID}
      open={panel.state.open}
      label={t("run.panel.show")}
      onOpen={panel.onOpen}
    />
  );
}

/**
 * The side panel of a run's page, the run read or on its way: its three tabs over what `renderTab`
 * draws of the shown one, and the `pages` over them.
 */
export function RunPanelFrame({
  panel,
  runId,
  subject,
  pages = NO_PAGES,
  renderPage,
  renderTab,
}: {
  panel: RunPanel;
  /** The run drawn: another one starts afresh. */
  runId?: string;
  /** The page's title, for the enlarged panel that covers it. */
  subject: ReactNode;
  pages?: RunPanelState["pages"];
  renderPage?: (page: RunPanelPage, nav: PanelNav) => ReactNode;
  renderTab: (tab: RunPanelTab) => ReactNode;
}) {
  const { t } = useTranslation("agents");
  const { state, dispatch, tab } = panel;
  const label = t("run.panel.label");
  return (
    <SidePanel
      id={RUN_PANEL_ID}
      label={label}
      open={state.open}
      onClose={panel.onClose}
      onClosed={panel.onClosed}
      enlarged={state.enlarged}
      onEnlargedChange={(enlarged) => dispatch({ type: "enlarge", enlarged })}
      subject={subject}
      width={PANEL_WIDTH}
    >
      <PanelContent
        key={runId}
        label={label}
        tabs={[
          { id: "overview", label: t("run.tabOverview") },
          { id: "results", label: t("run.tabResults") },
          { id: "trace", label: t("run.tabTrace") },
        ]}
        tab={tab}
        onTabChange={panel.selectTab}
        pages={pages}
        pageKey={pageKey}
        renderPage={(page, { nav }) => renderPage?.(page, nav)}
        onBack={() => dispatch({ type: "back" })}
      >
        {renderTab(tab)}
      </PanelContent>
    </SidePanel>
  );
}
