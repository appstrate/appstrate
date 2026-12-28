// SPDX-License-Identifier: Apache-2.0

/**
 * The shell's slots, apart from the shell itself: a page that fills one
 * (`DetailBar`, the tab bars, the chat, a side panel) imports this, and must not
 * drag the whole shell (sidebar, session, notifications) in with it.
 */

import {
  createContext,
  useContext,
  useLayoutEffect,
  useMemo,
  useState,
  type ComponentPropsWithoutRef,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { PageCoveredContext, SetPageCoveredContext } from "../hooks/use-page-covered";

/**
 * Where a page's own shell content lands. The header belongs to the shell, and
 * the shell stays mounted while pages come and go, so a page does not pass its
 * content down to it: it portals it into one of these slots, and it leaves with
 * the page.
 *
 * - `actions`: the page's controls, left of the notification bell, or at the
 *   right end of the title block's row when the page draws one
 *   (`ShellHeaderActions`).
 * - `lead`: the page's own title block, in a row under the breadcrumb
 *   (`ShellHeaderLead`).
 * - `tabs`: the page's tab bar, a second row inside the same band
 *   (`ShellHeaderTabs`).
 * - `panel`: the page's side panel, docked beside the page and its header
 *   (`ShellPanel`); the Work shell alone draws it.
 */
type HeaderSlotName = "actions" | "lead" | "tabs" | "panel";
type HeaderSlots = Record<HeaderSlotName, HTMLElement | null>;
type HeaderSlotSetters = Record<HeaderSlotName, (node: HTMLElement | null) => void>;

const NO_SLOTS: HeaderSlots = { actions: null, lead: null, tabs: null, panel: null };
const HeaderSlotsContext = createContext<HeaderSlots>(NO_SLOTS);
const HeaderSlotSettersContext = createContext<HeaderSlotSetters | null>(null);

/** Raised once by the layout, around both the header and the page it frames. */
export function ShellFrameProvider({ children }: { children: ReactNode }) {
  const [actions, setActions] = useState<HTMLElement | null>(null);
  const [lead, setLead] = useState<HTMLElement | null>(null);
  const [tabs, setTabs] = useState<HTMLElement | null>(null);
  const [panel, setPanel] = useState<HTMLElement | null>(null);
  const [covered, setCovered] = useState(false);
  const slots = useMemo(() => ({ actions, lead, tabs, panel }), [actions, lead, tabs, panel]);
  const setters = useMemo(
    () => ({ actions: setActions, lead: setLead, tabs: setTabs, panel: setPanel }),
    [],
  );
  return (
    <SetPageCoveredContext.Provider value={setCovered}>
      <PageCoveredContext.Provider value={covered}>
        <HeaderSlotSettersContext.Provider value={setters}>
          <HeaderSlotsContext.Provider value={slots}>{children}</HeaderSlotsContext.Provider>
        </HeaderSlotSettersContext.Provider>
      </PageCoveredContext.Provider>
    </SetPageCoveredContext.Provider>
  );
}

function HeaderPortal({ slot, children }: { slot: HeaderSlotName; children: ReactNode }) {
  const node = useContext(HeaderSlotsContext)[slot];
  return node ? createPortal(children, node) : null;
}

/** A page's controls for the header's right end, left of the notification bell. */
export function ShellHeaderActions({ children }: { children: ReactNode }) {
  return <HeaderPortal slot="actions">{children}</HeaderPortal>;
}

/** A page's title block, in the row under the trail. */
export function ShellHeaderLead({ children }: { children: ReactNode }) {
  return <HeaderPortal slot="lead">{children}</HeaderPortal>;
}

/**
 * A page's tab bar, in the header's second row. Portalled, so the bar keeps the
 * page's own context: tabs rendered here still answer the page's `<Tabs>`.
 */
export function ShellHeaderTabs({ children }: { children: ReactNode }) {
  return <HeaderPortal slot="tabs">{children}</HeaderPortal>;
}

/**
 * A page's side panel, beside the page and its header. `covering`: it stands over the whole page,
 * which the shell then takes out of reach ({@link usePageCovered}).
 */
export function ShellPanel({ covering, children }: { covering: boolean; children: ReactNode }) {
  const setCovered = useContext(SetPageCoveredContext);
  // Before the paint, and within the `flushSync` of a caller that goes back to the page.
  useLayoutEffect(() => {
    if (!covering || !setCovered) return;
    setCovered(true);
    return () => setCovered(false);
  }, [covering, setCovered]);
  return <HeaderPortal slot="panel">{children}</HeaderPortal>;
}

/** The element a slot's content is portalled into, drawn by the shell itself. */
export function HeaderSlotOutlet({
  slot,
  ...props
}: { slot: HeaderSlotName } & ComponentPropsWithoutRef<"div">) {
  const setters = useContext(HeaderSlotSettersContext);
  return <div ref={setters?.[slot]} {...props} />;
}
