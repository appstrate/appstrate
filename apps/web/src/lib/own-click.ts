// SPDX-License-Identifier: Apache-2.0

import type { MouseEvent } from "react";

/** A click that acts instead of following the link or the row it sits on. */
export function ownClick(act: () => void) {
  return (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    act();
  };
}
