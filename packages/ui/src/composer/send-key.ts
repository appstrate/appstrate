// SPDX-License-Identifier: Apache-2.0

/** The key that confirms a composition is the input method's (Safari: 229). */
export const isInputMethodKey = (event: KeyboardEvent) =>
  event.isComposing || event.keyCode === 229;

/** Enter alone sends. */
export function isSendKey(event: KeyboardEvent): boolean {
  if (event.key !== "Enter" || event.shiftKey || event.ctrlKey || event.metaKey) return false;
  return !isInputMethodKey(event);
}
