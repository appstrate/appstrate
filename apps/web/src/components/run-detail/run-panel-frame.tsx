// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@appstrate/ui/cn";
import { LOCAL_STORAGE_KEYS } from "@appstrate/ui/local-storage";
import type { RunPanelPage, RunPanelState } from "../../lib/run-panel";
import type { BreadcrumbEntry } from "../../stores/breadcrumb-store";
import { CrumbName } from "../shell-breadcrumb";
import { PanelContent } from "../side-panel/panel-content";
import type { PanelNav } from "../side-panel/panel-page";
import { createPanelWidth } from "../side-panel/panel-width";
import { SidePanel } from "../side-panel/side-panel";
import { SidePanelToggle } from "../side-panel/side-panel-toggle";
import { useRunTabs, type RunPanelView } from "./use-run-panel";

const RUN_PANEL_ID = "run-panel";

const PANEL_WIDTH = createPanelWidth(LOCAL_STORAGE_KEYS.runPanelWidth, 440);

/** The lines of a Trace turn from one to the next. */
const pageKey = (page: RunPanelPage) => (page.kind === "file" ? `file:${page.file.id}` : page.kind);

const isLine = (page: RunPanelPage) => page.kind === "line";

/** The header's button for the closed panel. */
export function RunPanelToggle({ panel }: { panel: RunPanelView }) {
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
 * The run the enlarged panel is about, as the header it covers says it: its agent, then its number
 * (`children`), which an inline run, alone of its agent, lacks.
 */
export function RunPanelSubject({
  agent,
  children,
}: {
  agent: BreadcrumbEntry;
  children?: ReactNode;
}) {
  return (
    <>
      <span
        title={agent.label || undefined}
        className={cn(
          "flex min-w-0 items-center gap-2",
          children && "text-muted-foreground text-sm font-normal",
        )}
      >
        <CrumbName crumb={agent} />
      </span>
      {children && (
        <>
          <span aria-hidden className="text-border font-normal">
            /
          </span>
          <span className="shrink-0">{children}</span>
        </>
      )}
    </>
  );
}

/**
 * The side panel of a run's page, the run read or on its way: its three tabs over the shown one's
 * content (`children`), and the `pages` over them.
 */
export function RunPanelFrame({
  panel,
  runId,
  subject,
  pages,
  renderPage,
  children,
}: {
  panel: RunPanelView;
  /** The run drawn: another one starts afresh. */
  runId?: string;
  /** A `RunPanelSubject`, for the enlarged panel that covers the header. */
  subject: ReactNode;
  pages: RunPanelState["pages"];
  renderPage: (page: RunPanelPage, nav: PanelNav) => ReactNode;
  children: ReactNode;
}) {
  const { t } = useTranslation("agents");
  const { state, dispatch, tab } = panel;
  const label = t("run.panel.label");
  const tabs = useRunTabs();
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
        tabs={tabs}
        tab={tab}
        onTabChange={panel.selectTab}
        pages={pages}
        pageKey={pageKey}
        besideList={isLine}
        renderPage={(page, { nav }) => renderPage(page, nav)}
        onBack={(left) => dispatch({ type: "back", left })}
      >
        {children}
      </PanelContent>
    </SidePanel>
  );
}
