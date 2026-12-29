// SPDX-License-Identifier: Apache-2.0

import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";

const SHOWN_TAB = "[role=tab][aria-selected=true]";

/** The way back of the shown page, else the shown tab. */
const focusHead = (layers: HTMLElement | null) =>
  layers?.lastElementChild?.querySelector<HTMLElement>(`[data-panel-back], ${SHOWN_TAB}`)?.focus();

/** A panel's content left with the focus in it: what the same commit draws in its place takes it. */
let left = false;

/**
 * The focus follows the pages: to a page's way back as it opens, and on the way back to the control
 * that opened it, scrolled to if the browser lost its place. A page turned into another by a control
 * of its own leaves the focus on it, and what it was opened from is no longer where to go back: what
 * is under it may take the focus, else its head does. A focus outside the panel stays there
 * when the pages close, and a panel that opens on a tab leaves it to its frame. A control that goes
 * with its tab, or with the whole content, leaves it to the tab shown next. `layers` holds one child
 * per layer, the shown one last: React may not have drawn yet a hidden one opened with it.
 * `beside`: the page is in reach beside the panel.
 */
export function usePageFocus(
  layers: RefObject<HTMLDivElement | null>,
  pages: readonly object[],
  tab: string | null,
  beside: boolean,
) {
  /** The control last pressed, of the panel (`within`) or of the page. */
  const pressed = useRef<{ control: HTMLElement; within: boolean } | null>(null);
  /** What opened each page of the stack. */
  const openers = useRef<(HTMLElement | null)[]>([]);
  const before = useRef<readonly object[] | null>(null);
  useLayoutEffect(() => {
    const content = layers.current;
    if (left) focusHead(content);
    return () => {
      left = !!content?.contains(document.activeElement);
      queueMicrotask(() => (left = false));
    };
  }, [layers]);
  useEffect(() => {
    const record = ({ target }: MouseEvent) => {
      const control = (target as Element).closest<HTMLElement>("button, a");
      pressed.current = control && { control, within: !!layers.current?.contains(control) };
    };
    document.addEventListener("click", record, true);
    return () => document.removeEventListener("click", record, true);
  }, [layers]);
  useEffect(() => {
    const gone = pressed.current?.within && !pressed.current.control.isConnected;
    if (gone && document.activeElement === document.body) focusHead(layers.current);
  }, [layers, tab]);
  useEffect(() => {
    const previous = before.current;
    before.current = pages;
    if (previous?.length === pages.length && pages.every((page, at) => page === previous[at])) {
      return;
    }
    const active = document.activeElement as HTMLElement | null;
    const focused = active === document.body ? null : active;
    const shown = pages[pages.length - 1];
    if (shown && !previous?.includes(shown)) {
      const first = pages.findIndex((page, index) => page !== previous?.[index]);
      openers.current.length = first;
      // Pressed before this content was drawn, it still has the focus.
      const control = pressed.current?.control ?? focused;
      const turned = !!control && !!layers.current?.lastElementChild?.contains(control);
      openers.current[first] = turned ? null : control;
      if (!turned) focusHead(layers.current);
      return;
    }
    if (!previous || (focused && !layers.current?.contains(focused))) return;
    // A link of the page that leads to a tab closes the pages too: the tab takes the focus then.
    const back = pressed.current?.control.hasAttribute("data-panel-back");
    const opener = back ? openers.current[pages.length] : null;
    if (opener?.isConnected && (beside || layers.current?.contains(opener))) opener.focus();
    else focusHead(layers.current);
  }, [layers, pages, beside]);
}
