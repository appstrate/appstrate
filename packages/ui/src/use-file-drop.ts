// SPDX-License-Identifier: Apache-2.0

import { useState, type DragEvent } from "react";

/** Those an area has: one inside another takes them first. */
const taken = new WeakSet<Event>();

/**
 * Files dropped on an element go to `take`; `null`: none does. `area` is spread on the element, `over`
 * says that they would go there.
 */
export function useFileDrop(take: ((files: File[]) => void) | null) {
  const [over, setOver] = useState(false);
  /** Whether it brings files, and here first. */
  const brings = (event: DragEvent) => {
    if (!event.dataTransfer.types.includes("Files") || taken.has(event.nativeEvent)) return false;
    taken.add(event.nativeEvent);
    // Left to itself the browser opens the file in place of the page.
    event.preventDefault();
    return true;
  };
  return {
    over,
    area: {
      onDragOver: (event: DragEvent) => {
        const here = brings(event);
        if (here && !take) event.dataTransfer.dropEffect = "none";
        setOver(here && take !== null);
      },
      onDragLeave: (event: DragEvent) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(false);
      },
      onDrop: (event: DragEvent) => {
        setOver(false);
        if (brings(event)) take?.(Array.from(event.dataTransfer.files));
      },
    },
  };
}
