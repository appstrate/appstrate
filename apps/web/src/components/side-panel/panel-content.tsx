// SPDX-License-Identifier: Apache-2.0

import { Activity, useRef, type ReactNode } from "react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@appstrate/ui/components/tabs";
import { useSelectedTabInStrip } from "../../hooks/use-selected-tab-in-strip";
import { PanelBand } from "./panel-band";
import { usePanelFrame } from "./panel-frame";
import { PANEL_COLUMN, type PanelNav } from "./panel-page";
import { usePageFocus } from "./use-page-focus";

export interface PanelTab<T extends string> {
  id: T;
  label: string;
  /** How many it holds, once known. */
  count?: number | null | undefined;
  /** What else its name says (what goes there). */
  note?: ReactNode;
  /** Its content takes the enlarged panel's whole width, and its height: it scrolls itself. */
  wide?: boolean;
}

/** A page of the stack; `back` names what is under it (absent: the page's or the tab's name). */
export interface StackedPage<P> {
  page: P;
  back?: string | undefined;
}

const LAYER_CLASS = "flex min-h-0 flex-1 flex-col";

function PanelTabs<T extends string>({
  tabs,
  label,
}: {
  tabs: readonly PanelTab<T>[];
  label: string;
}) {
  const strip = useSelectedTabInStrip();
  return (
    <div ref={strip} className="no-scrollbar scroll-fade-x min-w-0 overflow-x-auto">
      <TabsList variant="pill" aria-label={label} className="w-max justify-start">
        {tabs.map(({ id, label, count, note }) => (
          <TabsTrigger
            key={id}
            value={id}
            className="desktop-pointer:h-8 h-11 gap-1.5 px-2.5 py-0 focus-visible:ring-offset-0 focus-visible:ring-inset"
          >
            {label}
            {typeof count === "number" ? (
              <span className="text-muted-foreground font-normal tabular-nums">{count}</span>
            ) : null}
            {note}
          </TabsTrigger>
        ))}
      </TabsList>
    </div>
  );
}

/**
 * What a side panel holds, docked or in the phone's sheet: its tabs in the band over the shown tab's
 * content (`children`), or the page open over it. The tab and the pages under the shown one stay
 * mounted, hidden, so the way back finds each as it was.
 */
export function PanelContent<T extends string, P>({
  label,
  tabs,
  tab,
  onTabChange,
  children,
  pages,
  pageKey,
  pageName,
  renderPage,
  onBack,
}: {
  /** Names the tab list for screen readers. */
  label: string;
  tabs: readonly PanelTab<T>[];
  /** Null while the tab to show is not known: `children` stands for it. */
  tab: T | null;
  onTabChange: (tab: T) => void;
  children: ReactNode;
  /** An entry stays the same object as long as it is the same opening. */
  pages: readonly StackedPage<P>[];
  pageKey: (page: P) => string;
  /** The name of a page others stand over without a `back` of their own. */
  pageName?: (page: P) => string | undefined;
  renderPage: (page: P, at: { nav: PanelNav; shown: boolean }) => ReactNode;
  onBack: () => void;
}) {
  const shownTab = tabs.find(({ id }) => id === tab);
  const content = shownTab?.wide ? children : <div className={PANEL_COLUMN}>{children}</div>;
  const layers = useRef<HTMLDivElement>(null);
  const recordUse = usePageFocus(layers, pages, tab, usePanelFrame()?.open ?? true);
  const tabLabel = (shownTab ?? tabs[tabs.length - 1]!).label;
  const under = (index: number) => {
    const below = pages[index - 1];
    return pages[index]?.back ?? (below && pageName?.(below.page)) ?? tabLabel;
  };

  return (
    // `isolate`: what sticks inside stays under the panel's edge.
    <div ref={layers} className={`isolate ${LAYER_CLASS}`}>
      <Activity mode={pages.length === 0 ? "visible" : "hidden"}>
        <Tabs
          value={tab}
          onValueChange={(next) => onTabChange(next as T)}
          className={LAYER_CLASS}
          onClickCapture={recordUse(0)}
        >
          <PanelBand>
            <PanelTabs tabs={tabs} label={label} />
          </PanelBand>
          {tab === null ? (
            <div className="min-h-0 flex-1 overflow-hidden">{content}</div>
          ) : (
            <TabsContent value={tab} className="mt-0 min-h-0 flex-1 overflow-auto">
              {content}
            </TabsContent>
          )}
        </Tabs>
      </Activity>
      {pages.map(({ page }, index) => {
        const shown = index === pages.length - 1;
        return (
          <Activity key={`${index}:${pageKey(page)}`} mode={shown ? "visible" : "hidden"}>
            <div className={LAYER_CLASS} onClickCapture={recordUse(index + 1)}>
              {renderPage(page, {
                nav: { back: { label: under(index), onClick: onBack } },
                shown,
              })}
            </div>
          </Activity>
        );
      })}
    </div>
  );
}
