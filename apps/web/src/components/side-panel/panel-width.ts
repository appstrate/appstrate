// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useState, type RefObject } from "react";
import { useStore } from "zustand";
import type { LocalStorageEntry } from "@appstrate/ui/local-storage";
import { createPanelWidthStore } from "../../stores/panel-width-store";

const MIN_WIDTH = 300;
const MAX_RATIO = 0.6;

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
 * The docked panel's width, one whatever it shows, clamped between a floor and a share of the row it
 * is docked in (its containing block), so it never squeezes the page out.
 */
export function usePanelWidth(
  { store, initial }: PanelWidth,
  panel: RefObject<HTMLElement | null>,
) {
  const { width, dragging, setLive, commit, setDragging } = useStore(store);
  const [rowWidth, setRowWidth] = useState(0);

  useEffect(() => {
    const row = panel.current?.offsetParent;
    if (!row) return;
    const observer = new ResizeObserver(() => setRowWidth(row.clientWidth));
    observer.observe(row);
    return () => observer.disconnect();
  }, [panel]);

  // Before the first measure the row is unknown: do not clamp against 0.
  const max = rowWidth > 0 ? Math.max(MIN_WIDTH, rowWidth * MAX_RATIO) : Infinity;
  const clamp = useCallback((next: number) => Math.min(Math.max(next, MIN_WIDTH), max), [max]);

  return {
    width: clamp(width ?? initial),
    min: MIN_WIDTH,
    max,
    clamp,
    dragging,
    setLive,
    commit,
    setDragging,
  };
}
