// SPDX-License-Identifier: Apache-2.0

import { useCallback, useLayoutEffect, useState, type RefObject } from "react";
import { useStore } from "zustand";
import type { LocalStorageEntry } from "@appstrate/ui/local-storage";
import { createPanelWidthStore } from "../../stores/panel-width-store";
import { SIDEBAR_WIDTH } from "../../stores/sidebar-store";

/** Its tabs side by side, a run's three or the chat's four, and a line of the Trace that still says what it did. */
const MIN_WIDTH = 360;
const MAX_RATIO = 0.6;
/** At most this share of the row until someone sizes it: the page keeps the larger one. */
const INITIAL_RATIO = 0.45;
/** What the page keeps beside a panel wider than {@link MIN_WIDTH}: the measure of a text, or of a list. */
const PAGE_WIDTH = 480;

/** From where a list and what is read of its active line stand side by side. */
const COLUMNS_WIDTH = 680;

/** The windows that hold the sidebar, the page and the panel side by side; narrower, it is a sheet. */
export const PANEL_DOCKS = `(min-width: ${SIDEBAR_WIDTH.default + PAGE_WIDTH + MIN_WIDTH}px)`;

/** One user's width of the side panel: where the browser remembers it, and what it is by default. */
export interface PanelWidth {
  store: ReturnType<typeof createPanelWidthStore>;
  initial: number;
}

/** Called once per user of the panel, at its module's head. */
export function createPanelWidth(entry: LocalStorageEntry, initial: number): PanelWidth {
  return { store: createPanelWidthStore(entry, (width) => Math.max(width, MIN_WIDTH)), initial };
}

/**
 * The docked panel's width, one whatever it shows, clamped between a floor and what the row it is
 * docked in (its containing block) leaves beside the page, at most a share of it.
 */
export function usePanelWidth(
  { store, initial }: PanelWidth,
  panel: RefObject<HTMLElement | null>,
  enlarged: boolean,
) {
  const { width, dragging, setLive, commit, setDragging } = useStore(store);
  const [rowWidth, setRowWidth] = useState(0);

  // Read before the first paint.
  useLayoutEffect(() => {
    const row = panel.current?.offsetParent;
    if (!row) return;
    const measure = () => setRowWidth(row.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    return () => observer.disconnect();
  }, [panel]);

  const max = Math.max(MIN_WIDTH, Math.min(rowWidth * MAX_RATIO, rowWidth - PAGE_WIDTH));
  const clamp = useCallback((next: number) => Math.min(Math.max(next, MIN_WIDTH), max), [max]);

  /** None before the row is measured: a first width would slide to the right one. */
  const docked =
    rowWidth > 0 ? clamp(width ?? Math.min(initial, rowWidth * INITIAL_RATIO)) : undefined;

  return {
    width: docked,
    /** It holds two columns, at the size it goes to. */
    wide: (enlarged ? rowWidth : (docked ?? 0)) >= COLUMNS_WIDTH,
    min: MIN_WIDTH,
    max,
    clamp,
    dragging,
    setLive,
    commit,
    setDragging,
  };
}
