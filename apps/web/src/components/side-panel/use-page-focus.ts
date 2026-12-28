// SPDX-License-Identifier: Apache-2.0

import { useEffect, useRef, type MouseEvent, type RefObject } from "react";

const SHOWN_TAB = "[role=tab][aria-selected=true]";

/**
 * The focus follows the pages: to a page's way back as it opens, and on the way back to the control
 * that opened it, scrolled to if the browser lost its place. A focus outside the panel stays there
 * when the pages close. A control that leads to another tab goes with its own: the tab that opened
 * takes the focus. `layers` holds one child per layer, the shown one last: React may not have drawn
 * yet a hidden one opened with it.
 */
export function usePageFocus(
  layers: RefObject<HTMLDivElement | null>,
  pages: readonly object[],
  tab: string | null,
  open: boolean,
) {
  /** The control last used in each layer. */
  const used = useRef<(HTMLElement | null)[]>([]);
  const before = useRef({ pages, open });
  useEffect(() => {
    const lost = document.activeElement === document.body && used.current[0]?.isConnected === false;
    if (lost) layers.current?.querySelector<HTMLElement>(SHOWN_TAB)?.focus();
  }, [layers, tab]);
  useEffect(() => {
    const previous = before.current;
    before.current = { pages, open };
    const layer = layers.current?.lastElementChild;
    if (previous.pages === pages || !layer) return;
    const shown = pages[pages.length - 1];
    if (shown && !previous.pages.includes(shown)) {
      layer.querySelector<HTMLElement>("[data-panel-back]")?.focus();
      return;
    }
    // Opened again on a tab: the frame places the focus, what the last visit used is past.
    if (!previous.open) return;
    const focused = document.activeElement;
    if (focused && focused !== document.body && !layers.current?.contains(focused)) return;
    const opener = used.current[pages.length];
    const target = opener?.isConnected
      ? opener
      : layer.querySelector<HTMLElement>(`[data-panel-back], ${SHOWN_TAB}`);
    target?.focus();
  }, [layers, pages, open]);
  return (depth: number) => (event: MouseEvent) => {
    used.current[depth] = (event.target as Element).closest<HTMLElement>("button, a");
  };
}
