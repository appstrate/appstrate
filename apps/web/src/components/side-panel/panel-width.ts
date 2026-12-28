// SPDX-License-Identifier: Apache-2.0

import { useCallback, useLayoutEffect, useState, type RefObject } from "react";
import { useStore } from "zustand";
import type { LocalStorageEntry } from "@appstrate/ui/local-storage";
import { createPanelWidthStore } from "../../stores/panel-width-store";

const MIN_WIDTH = 300;
const MAX_RATIO = 0.6;
/** At most this share of the row until someone sizes it: the page keeps the larger one. */
const INITIAL_RATIO = 0.45;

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

  const max = Math.max(MIN_WIDTH, rowWidth * MAX_RATIO);
  const clamp = useCallback((next: number) => Math.min(Math.max(next, MIN_WIDTH), max), [max]);

  return {
    /** None before the row is measured: a first width would slide to the right one. */
    width: rowWidth > 0 ? clamp(width ?? Math.min(initial, rowWidth * INITIAL_RATIO)) : undefined,
    min: MIN_WIDTH,
    max,
    clamp,
    dragging,
    setLive,
    commit,
    setDragging,
  };
}
