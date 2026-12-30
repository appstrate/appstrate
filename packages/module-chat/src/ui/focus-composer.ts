// SPDX-License-Identifier: Apache-2.0

import { shouldAutofocusComposer } from "@appstrate/ui/composer/composer-focus";

/**
 * Gives the focus to the composer of the thread `from` is in, not the first one in the document. On
 * a phone, whose keyboard comes up with it, only when its person `asked` to write.
 */
export function focusThreadComposer(from: Element | null, { asked = false } = {}): void {
  if (!asked && !shouldAutofocusComposer()) return;
  from
    ?.closest("[data-chat-thread]")
    ?.querySelector<HTMLElement>("[data-thread-field] [contenteditable]")
    ?.focus({ preventScroll: true });
}
