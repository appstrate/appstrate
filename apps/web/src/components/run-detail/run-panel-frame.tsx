// SPDX-License-Identifier: Apache-2.0

import { useEffect, useState, type ReactNode } from "react";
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
 * The side panel of a run's page, the run read or on its way: its three tabs over what `renderTab`
 * draws of the shown one, and the `pages` over them. Closed, it draws nothing.
 */
export function RunPanelFrame({
  panel,
  subject,
  pages = NO_PAGES,
  renderPage,
  renderTab,
}: {
  panel: RunPanel;
  /** The page's title, for the enlarged panel that covers it. */
  subject: ReactNode;
  pages?: RunPanelState["pages"];
  renderPage?: (page: RunPanelPage, nav: PanelNav) => ReactNode;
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
      subject={subject}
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
        pages={drawn ? pages : NO_PAGES}
        pageKey={(page) =>
          page.kind === "file" ? `file:${page.file.id}` : "id" in page ? page.id : page.kind
        }
        renderPage={(page, { nav }) => renderPage?.(page, nav)}
        onBack={() => dispatch({ type: "back" })}
      >
        {drawn && renderTab(tab)}
      </PanelContent>
    </SidePanel>
  );
}
