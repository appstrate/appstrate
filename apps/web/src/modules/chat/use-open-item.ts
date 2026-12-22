// SPDX-License-Identifier: Apache-2.0

import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";

/**
 * The open item's disclosure trigger inside `container` (Base UI marks it `data-panel-open`); the
 * item's own root counts as a container, the selector matching against the whole document.
 */
export function openItemTrigger(container: ParentNode | null): HTMLElement | null {
  return container?.querySelector<HTMLElement>("[data-open-item] [data-panel-open]") ?? null;
}

/**
 * Where the focus was when the list's open item became `openId`, for {@link useOpenItem}: its line
 * may be drawn only once a read answers, and the reader may have gone elsewhere meanwhile.
 */
export function useFocusAtOpening(openId: string | null): RefObject<Element | null> {
  const ref = useRef<Element | null>(null);
  useLayoutEffect(() => {
    ref.current = document.activeElement;
  }, [openId]);
  return ref;
}

/**
 * Props for an Agents or Tools item's disclosure root: once open it scrolls into view and its trigger takes the
 * focus, so an item opened from the thread, the summary or a missed reveal is in sight and reached.
 * A focus the reader moved since stays theirs.
 */
export function useOpenItem(open: boolean, focusAtOpening: RefObject<Element | null>) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const root = ref.current;
    if (!open || !root) return;
    root.scrollIntoView({ block: "nearest" });
    const focused = document.activeElement;
    // Nowhere in particular: the body, or the sheet the line is in.
    const free = !focused || focused.contains(root);
    if (free || focused === focusAtOpening.current) {
      openItemTrigger(root)?.focus({ preventScroll: true });
    }
  }, [open, focusAtOpening]);
  return { ref, "data-open-item": open ? "" : undefined };
}
