// SPDX-License-Identifier: Apache-2.0

import type { MouseEvent } from "react";

/** What answers a click by itself: a click on it is its own, not the row's. */
const OWN_CLICK =
  'a,button,input,select,textarea,label,summary,[role="button"],[role="menuitem"],[role="checkbox"],[role="switch"],[role="combobox"],[role="radio"],[role="tab"],[tabindex]:not([tabindex="-1"])';

type Press = Pick<MouseEvent, "metaKey" | "ctrlKey" | "shiftKey" | "altKey">;

/** A press the browser keeps: it opens a link's address elsewhere, another tab or window. */
export const isModifiedPress = (e: Press) => e.metaKey || e.ctrlKey || e.shiftKey || e.altKey;

/**
 * A raised element sits above the row's cover and takes the click meant for the row: a name
 * kept readable (its `title`), or a held cell. Whatever is not a control hands the click over.
 * A plain click only (a modifier is the link's own business), on what is inside the row (a menu
 * portal bubbles through React, not through the DOM). Only a control INSIDE the row keeps the
 * click: the row may sit in a focusable ancestor (a tab panel is `tabindex="0"`), which is no
 * control of the row's.
 */
export function handOver(
  e: Press & Pick<MouseEvent, "target"> & { currentTarget: Pick<Element, "contains"> },
  open: () => void,
) {
  const target = e.target as Element;
  if (isModifiedPress(e)) return;
  if (!e.currentTarget.contains(target)) return;
  const control = target.closest(OWN_CLICK);
  if (control && e.currentTarget.contains(control)) return;
  open();
}

/** A link's `onClick`: a plain press calls `open`; a modified one keeps the link's address. */
export const plainPress = (open: () => void) => (e: Press & Pick<MouseEvent, "preventDefault">) => {
  if (isModifiedPress(e)) return;
  e.preventDefault();
  open();
};
