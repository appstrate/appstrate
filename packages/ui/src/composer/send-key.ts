// SPDX-License-Identifier: Apache-2.0

import { isInputMethodKey } from "../keyboard.ts";

/** Enter alone sends. */
export function isSendKey(event: KeyboardEvent): boolean {
  if (event.key !== "Enter" || event.shiftKey || event.ctrlKey || event.metaKey) return false;
  return !isInputMethodKey(event);
}
