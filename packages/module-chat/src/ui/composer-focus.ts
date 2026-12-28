// SPDX-License-Identifier: Apache-2.0

/** Auto-focus only on wide screens whose primary pointing device supports hover. */
export function shouldAutofocusComposer(): boolean {
  return (
    typeof window === "undefined" ||
    window.matchMedia("(min-width: 48rem) and (hover: hover) and (pointer: fine)").matches
  );
}

/** The person is in the side panel of the page (`SidePanel`): a composer that mounts leaves them there. */
export function isFocusInSidePanel(): boolean {
  return typeof document !== "undefined" && !!document.activeElement?.closest("[data-side-panel]");
}

/**
 * Where the composer auto-focuses, it takes the focus: the one of the thread `from` is in, not the
 * first one in the document.
 */
export function focusThreadComposer(from: Element | null): void {
  if (!shouldAutofocusComposer()) return;
  from
    ?.closest("[data-chat-thread]")
    ?.querySelector<HTMLElement>("[data-aui-composer-type=thread] [contenteditable]")
    ?.focus({ preventScroll: true });
}
