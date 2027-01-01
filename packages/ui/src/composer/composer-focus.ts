// SPDX-License-Identifier: Apache-2.0

/** Its person is in the side panel of the page: a field that appears leaves them there. */
export const isFocusInSidePanel = () =>
  typeof document !== "undefined" && !!document.activeElement?.closest("[data-side-panel]");
