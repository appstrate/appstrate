// SPDX-License-Identifier: Apache-2.0

import { Activity, useMemo, useRef, type ReactNode } from "react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@appstrate/ui/components/tabs";
import { useSelectedTabInStrip } from "../../hooks/use-selected-tab-in-strip";
import { PanelBand } from "./panel-band";
import { usePanelFrame, usePanelWide } from "./panel-frame";
import type { PanelNav } from "./panel-page";
import type { StackedPage } from "./stacked-page";
import { usePageFocus } from "./use-page-focus";

export interface PanelTab<T extends string> {
  id: T;
  label: string;
  /** How many it holds, once known. */
  count?: number | null | undefined;
  /** What else its name says (what goes there). */
  note?: ReactNode;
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
            className="desktop-pointer:h-8 h-11 gap-1.5 px-2 py-0 focus-visible:ring-offset-0 focus-visible:ring-inset"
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
  besideList,
  renderPage,
  onBack,
}: {
  /** Names the tab list for screen readers. */
  label: string;
  tabs: readonly PanelTab<T>[];
  /** Null while the tab to show is not known, one of the first: `children` stands for it. */
  tab: T | null;
  onTabChange: (tab: T) => void;
  children: ReactNode;
  /** An entry stays the same object as long as it is the same opening. */
  pages: readonly StackedPage<P>[];
  /** The same for two pages: one turns into the other, its band as it was. */
  pageKey: (page: P) => string;
  /** What is under it draws it at its side where the panel is wide (`PanelColumns`): no page then. */
  besideList: (page: P) => boolean;
  renderPage: (page: P, at: { nav: PanelNav; shown: boolean }) => ReactNode;
  /** To the first `left` pages: a list goes with the line read beside it. */
  onBack: (left: number) => void;
}) {
  const shownTab = tabs.find(({ id }) => id === tab);
  const layers = useRef<HTMLDivElement>(null);
  const { enlarged, onEnlargedChange } = usePanelFrame();
  const wide = usePanelWide();
  const over = useMemo(
    () => (wide ? pages.filter(({ page }) => !besideList(page)) : pages),
    [wide, pages, besideList],
  );
  usePageFocus(layers, over, tab, !!onEnlargedChange && !enlarged);
  const tabLabel = (shownTab ?? tabs[0]!).label;

  return (
    // `isolate`: what sticks inside stays under the panel's edge.
    <div ref={layers} className={`isolate ${LAYER_CLASS}`}>
      <Activity mode={over.length === 0 ? "visible" : "hidden"}>
        <Tabs value={tab} onValueChange={(next) => onTabChange(next as T)} className={LAYER_CLASS}>
          <PanelBand>
            <PanelTabs tabs={tabs} label={label} />
          </PanelBand>
          {tab === null ? (
            <div className="min-h-0 flex-1 overflow-hidden">{children}</div>
          ) : (
            <TabsContent value={tab} className="mt-0 min-h-0 flex-1 overflow-auto">
              {children}
            </TabsContent>
          )}
        </Tabs>
      </Activity>
      {pages.map((entry, index) => {
        if (!over.includes(entry)) return null;
        const { page, back = tabLabel } = entry;
        const shown = entry === over[over.length - 1];
        return (
          <Activity key={`${index}:${pageKey(page)}`} mode={shown ? "visible" : "hidden"}>
            <div className={LAYER_CLASS}>
              {renderPage(page, { nav: { label: back, onClick: () => onBack(index) }, shown })}
            </div>
          </Activity>
        );
      })}
    </div>
  );
}
