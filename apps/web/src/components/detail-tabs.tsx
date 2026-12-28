// SPDX-License-Identifier: Apache-2.0

import * as React from "react";
import { Link, type To } from "react-router";
import type { LucideIcon } from "lucide-react";
import { Badge } from "@appstrate/ui/components/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@appstrate/ui/components/tabs";
import { cn } from "@appstrate/ui/cn";
import { ShellHeaderTabs } from "@/components/shell-header-slots";
import { INTEGRATED_TABLE_SURFACE } from "@/lib/table-surface";

export interface DetailTab<T extends string> {
  value: T;
  label: string;
  /** Drawn by the header's tab bar only (`HeaderTabBar`). */
  icon?: LucideIcon;
  /** A tab that is an address of its own: drawn as a link, the router owns the switch. */
  href?: To;
  /** What waits there, counted beside the label; absent or 0 draws nothing. */
  count?: number;
}

/** The tabs root of a detail page; the header, the tab bar and the panels all live inside it. */
export function DetailTabs<T extends string>({
  value,
  onChange,
  children,
}: {
  value: T;
  onChange: (value: T) => void;
  children: React.ReactNode;
}) {
  return (
    <Tabs value={value} onValueChange={(next) => onChange(next as T)}>
      {children}
    </Tabs>
  );
}

/** The rule under `ContentTabBar`, and the gap to what follows; its skeleton's too. */
export const CONTENT_TAB_RULE = "mb-6 shadow-[inset_0_-1px_0_0_var(--color-border)]";

/** Brings the selected tab into the strip as it changes: an address may open one the edge hides. */
function useSelectedTabInStrip() {
  const strip = React.useRef<HTMLDivElement>(null);
  const shown = React.useRef<HTMLElement | null>(null);
  React.useEffect(() => {
    const tab = strip.current?.querySelector<HTMLElement>("[aria-selected=true]");
    if (!strip.current || !tab || tab === shown.current) return;
    shown.current = tab;
    strip.current.scrollLeft = tab.offsetLeft - (strip.current.clientWidth - tab.offsetWidth) / 2;
  });
  return strip;
}

/**
 * Underlined tabs: the tab list of `HeaderTabBar` and of `ContentTabBar`. Needs a `<Tabs>` above.
 */
function UnderlineTabList<T extends string>({
  tabs,
  label,
}: {
  tabs: readonly DetailTab<T>[];
  /** Names the tab list for screen readers. */
  label?: string;
}) {
  const strip = useSelectedTabInStrip();
  return (
    <div className="flex items-center">
      {/* The dashboard's recent agents row fades the same way: shadcn's
          scroll-driven `scroll-fade-x`, on the edge that hides tabs only. */}
      <div ref={strip} className="no-scrollbar scroll-fade-x min-w-0 overflow-x-auto">
        {/* A link tab is its link: arrow keys only move the focus and Enter or Space follows it
            (manual activation), so the router is the one thing that navigates. */}
        <TabsList
          variant="line"
          aria-label={label}
          activateOnFocus={!tabs.some((tab) => tab.href)}
          className="h-11 w-max justify-start gap-1 md:gap-2"
        >
          {tabs.map(({ value, label, icon: Icon, href, count }) => (
            <TabsTrigger
              key={value}
              value={value}
              render={href ? <Link to={href} /> : undefined}
              nativeButton={!href}
              className="h-full gap-2 px-2.5 py-0 max-sm:px-2 md:px-3"
            >
              {Icon && <Icon className="size-4 shrink-0" aria-hidden />}
              {label}
              {!!count && (
                <Badge
                  variant="warning"
                  className="h-5 min-w-5 rounded-full px-1.5 font-normal tabular-nums"
                  data-testid={`tab-count-${value}`}
                >
                  {count}
                </Badge>
              )}
            </TabsTrigger>
          ))}
        </TabsList>
      </div>
    </div>
  );
}

/**
 * The tab bar of a page whose title block is in the shell header (`DetailBar`):
 * `UnderlineTabList`, portalled to the header, where the band's own rule runs
 * under it. Must render inside the page's `DetailTabs`: the portal keeps the
 * tabs' context.
 */
export function HeaderTabBar<T extends string>({ tabs }: { tabs: readonly DetailTab<T>[] }) {
  return (
    <ShellHeaderTabs>
      <UnderlineTabList tabs={tabs} />
    </ShellHeaderTabs>
  );
}

/** The tab bar a page draws in its own body (a settings page), on its rule; inside a `<Tabs>`. */
export function ContentTabBar<T extends string>({
  tabs,
  label,
}: {
  tabs: readonly DetailTab<T>[];
  label?: string;
}) {
  return (
    <div className={CONTENT_TAB_RULE}>
      <UnderlineTabList tabs={tabs} label={label} />
    </div>
  );
}

/**
 * One tab's content, laid on the page: its blocks (tables, sections, notices) draw
 * their own surfaces, so a wrapping card would only nest them. `framed` is for a
 * two-pane surface (a settings rail beside its section) whose frame is the surface.
 */
export function DetailTabPanel({
  value,
  framed,
  children,
}: {
  value: string;
  framed?: boolean;
  children: React.ReactNode;
}) {
  return (
    <TabsContent
      value={value}
      className={cn("mt-0", framed && "bg-card overflow-hidden rounded-lg border")}
      {...(framed ? INTEGRATED_TABLE_SURFACE : {})}
    >
      {children}
    </TabsContent>
  );
}

export interface CollectionTabOption<T extends string> {
  value: T;
  label: string;
}

/**
 * Tabs that split ONE collection into parts (organization and space roles, remote and local
 * integrations), unlike the tabs of a detail page, which move between views of one object.
 * They sit at the head of a list's bar, on the line of its search and at its height. Under a row
 * of underlined tabs they are the lighter second row (a space's settings entry split in tabs).
 */
export function CollectionTabs<T extends string>({
  value,
  options,
  label,
  onChange,
  hrefOf,
}: {
  value: T;
  options: CollectionTabOption<T>[];
  /** Names the tab list for screen readers. */
  label: string;
  /** Absent when `hrefOf` is given: the parts are then addresses. */
  onChange?: (value: T) => void;
  /** Draws each part as a link to its own address, for a split the router owns beyond one param. */
  hrefOf?: (value: T) => To;
}) {
  return (
    <Tabs value={value} onValueChange={onChange && ((next) => onChange(next as T))}>
      {/* A link tab is its link: arrow keys only move the focus and Enter or Space follows it
          (manual activation), so the router is the one thing that navigates. */}
      <TabsList aria-label={label} activateOnFocus={!hrefOf} className="h-8 shrink-0 p-0.5">
        {options.map((option) => (
          <TabsTrigger
            key={option.value}
            value={option.value}
            render={hrefOf ? <Link to={hrefOf(option.value)} /> : undefined}
            nativeButton={!hrefOf}
            className="h-7 px-2.5 text-sm"
          >
            {option.label}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  );
}
