// SPDX-License-Identifier: Apache-2.0

import { useEffect, useState, type RefObject } from "react";

/** One screen ahead of the reader, both ways. */
const MARGIN = "100% 0px";

/** Whether `ref`'s element has come near what the shell's scrolling `<main>` shows; true for good. */
export function useNearScreen(ref: RefObject<Element | null>): boolean {
  const [near, setNear] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || near) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setNear(true);
      },
      // The margin counts only around the element that scrolls.
      { root: el.closest("main"), rootMargin: MARGIN },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref, near]);
  return near;
}
