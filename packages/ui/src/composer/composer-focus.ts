// SPDX-License-Identifier: Apache-2.0

/** The field takes the focus by itself where no keyboard rises with it: the CSS `desktop-pointer`. */
export const shouldAutofocusComposer = () =>
  typeof window === "undefined" ||
  window.matchMedia("(min-width: 48rem) and (hover: hover) and (pointer: fine)").matches;

/** Its person is in the side panel of the page: a field that appears leaves them there. */
export const isFocusInSidePanel = () =>
  typeof document !== "undefined" && !!document.activeElement?.closest("[data-side-panel]");
