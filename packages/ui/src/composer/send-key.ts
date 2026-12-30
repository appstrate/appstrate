// SPDX-License-Identifier: Apache-2.0

/** Enter alone sends. The one that confirms a composition is the input method's (Safari: 229). */
export function isSendKey(event: KeyboardEvent): boolean {
  if (event.key !== "Enter" || event.shiftKey || event.ctrlKey || event.metaKey) return false;
  return !event.isComposing && event.keyCode !== 229;
}
