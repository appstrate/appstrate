// SPDX-License-Identifier: Apache-2.0

/**
 * Attaching files to the composer, decided once for every way in: the desktop's attach button, the
 * phone's row in the tools panel, and a paste into the field.
 *
 * The picker is not `ComposerPrimitive.AddAttachment`: that primitive silently drops a file that
 * comes back after the element that opened the picker unmounted, and on a phone that element is a
 * row of the tools panel, which closes on the very tap that opens the picker. Here the file goes to
 * the composer the tap was made in, whatever became of the row. A refused file is reported by the
 * runtime (`composer.attachmentAddError`, shown above the composer).
 */

import { useComposerAddAttachment } from "@assistant-ui/core/react";
import { useAui } from "@assistant-ui/react";
import { attachUnavailableKey, isTooLarge } from "./attachment-adapter.ts";
import { useChatHost } from "./runtime-context.ts";

export interface ComposerAttach {
  /** Adds files to the composer, or `null` while it takes none (a paste falls through). */
  add: ((files: File[]) => void) | null;
  /** Opens the native picker, or `null` while nothing can be attached from a button. */
  pick: (() => void) | null;
  /** Why the buttons are inert, when the host says so; `null` otherwise. */
  unavailable: string | null;
}

export function useComposerAttach(): ComposerAttach {
  const { t, attachTarget } = useChatHost();
  const { disabled, addAttachment } = useComposerAddAttachment();
  const aui = useAui();
  const unavailable =
    "unavailable" in attachTarget ? t(attachUnavailableKey(attachTarget.unavailable)) : null;
  // A paste still goes in while the host says no: the runtime's refusal is its only feedback, the
  // field having no button to grey out.
  const add = disabled
    ? null
    : (files: File[]) => {
        // Those it refuses last: a file taken after one clears what is said of it.
        const refusedLast = [...files].sort(
          (a, b) => Number(isTooLarge(a)) - Number(isTooLarge(b)),
        );
        for (const file of refusedLast) void addAttachment(file).catch(() => {});
      };
  const pick =
    add && !unavailable
      ? () => {
          const input = document.createElement("input");
          input.type = "file";
          input.multiple = true;
          input.hidden = true;
          const accept = aui.composer.getState().attachmentAccept;
          if (accept !== "*") input.accept = accept;
          input.onchange = () => {
            const files = Array.from(input.files ?? []);
            input.remove();
            add(files);
          };
          input.oncancel = () => input.remove();
          document.body.appendChild(input);
          input.click();
        }
      : null;
  return { add, pick, unavailable };
}
