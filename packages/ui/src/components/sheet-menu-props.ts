// SPDX-License-Identifier: Apache-2.0

/** What the responsive menus (`DropdownMenu`, `Popover`) do to a call site's props on a phone. */

import { type AnchoredKey, splitAnchoring } from "./primitive-props.ts";

/** A bottom sheet has no anchor to place itself against: the positioning props are dropped. */
export function withoutAnchoring<P extends object>(props: P): Omit<P, AnchoredKey> {
  return splitAnchoring(props)[1];
}

/**
 * What a trigger is called, read when it is pressed: the sheet's accessible name when the content
 * gives none. The call site's `label` first, else its text without what assistive technology skips
 * (`aria-hidden`): a tile's initials are not part of the name beside it.
 */
export function triggerName(trigger: HTMLElement, label?: string): string {
  return label ?? trigger.getAttribute("aria-label") ?? announcedText(trigger).trim();
}

const TEXT_NODE = 3;
const ELEMENT_NODE = 1;

function announcedText(node: Node): string {
  if (node.nodeType === TEXT_NODE) return node.textContent ?? "";
  if (node.nodeType === ELEMENT_NODE && (node as Element).getAttribute("aria-hidden") === "true")
    return "";
  return Array.from(node.childNodes, announcedText).join("");
}
