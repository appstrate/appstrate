// SPDX-License-Identifier: Apache-2.0

/**
 * Opening the native file picker for the composer, from the desktop's attach button and from the
 * phone's tools panel alike.
 *
 * Not `ComposerPrimitive.AddAttachment`: that primitive silently drops a file that comes back after
 * the element that opened the picker unmounted, and on a phone that element is a row of the tools
 * panel, which closes on the very tap that opens the picker. Here the file goes to the composer the
 * tap was made in, whatever became of the row. A refused file is still reported by the runtime
 * (`composer.attachmentAddError`, shown above the composer).
 */

import { useComposerAddAttachment } from "@assistant-ui/core/react";
import { useAui } from "@assistant-ui/react";

/** Opens the picker, or `null` while the composer takes no attachment. */
export function useAttachPicker(): (() => void) | null {
  const { disabled, addAttachment } = useComposerAddAttachment();
  const aui = useAui();
  if (disabled) return null;
  return () => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    input.hidden = true;
    const accept = aui.composer.getState().attachmentAccept;
    if (accept !== "*") input.accept = accept;
    input.onchange = () => {
      const files = Array.from(input.files ?? []);
      input.remove();
      for (const file of files) void addAttachment(file).catch(() => {});
    };
    input.oncancel = () => input.remove();
    document.body.appendChild(input);
    input.click();
  };
}
