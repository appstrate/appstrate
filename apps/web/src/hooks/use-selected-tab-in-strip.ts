// SPDX-License-Identifier: Apache-2.0

import { useEffect, useRef } from "react";

/** Brings the selected tab into the strip as it changes: an address may open one the edge hides. */
export function useSelectedTabInStrip() {
  const strip = useRef<HTMLDivElement>(null);
  const shown = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const tab = strip.current?.querySelector<HTMLElement>("[aria-selected=true]");
    if (!strip.current || !tab || tab === shown.current) return;
    shown.current = tab;
    strip.current.scrollLeft = tab.offsetLeft - (strip.current.clientWidth - tab.offsetWidth) / 2;
  });
  return strip;
}
