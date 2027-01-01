// SPDX-License-Identifier: Apache-2.0

/** The key that confirms a composition is the input method's (Safari: 229). */
export const isInputMethodKey = (event: KeyboardEvent) =>
  event.isComposing || event.keyCode === 229;

/** A field takes the focus by itself where no keyboard rises with it: the CSS `desktop-pointer`. */
export const shouldAutofocus = () =>
  typeof window === "undefined" ||
  window.matchMedia("(min-width: 48rem) and (hover: hover) and (pointer: fine)").matches;
