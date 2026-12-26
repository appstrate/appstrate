// SPDX-License-Identifier: Apache-2.0

import { useEffect, useState, type RefObject } from "react";

/** One screen ahead of the reader, both ways. */
const MARGIN = "100% 0px";

/**
 * Whether `ref`'s element has come near what `scroller` shows, or was drawn whatever is on screen
 * (`already`); true for good.
 */
export function useNearScreen(
  ref: RefObject<Element | null>,
  scroller: Element | null,
  already: boolean,
): boolean {
  const [near, setNear] = useState(already);
  if (already && !near) setNear(true);
  useEffect(() => {
    const el = ref.current;
    if (!el || !scroller || near) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setNear(true);
      },
      // The margin counts only around the element that scrolls.
      { root: scroller, rootMargin: MARGIN },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref, scroller, near]);
  return near;
}
