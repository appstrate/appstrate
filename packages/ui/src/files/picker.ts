// SPDX-License-Identifier: Apache-2.0

import type { FileFieldLimits } from "@appstrate/core/form";

/**
 * Opens the browser's file picker. Hung from the page: what was pressed may be gone once it answers,
 * like the row of a phone's menu.
 */
export function openPicker({ accept, multiple }: FileFieldLimits, take: (files: File[]) => void) {
  const input = document.createElement("input");
  input.type = "file";
  input.hidden = true;
  input.multiple = !!multiple;
  if (accept) input.accept = accept;
  input.onchange = () => {
    input.remove();
    take(Array.from(input.files ?? []));
  };
  input.oncancel = () => input.remove();
  document.body.appendChild(input);
  input.click();
}
