// SPDX-License-Identifier: Apache-2.0

import { createContext, useContext, type ReactNode } from "react";

/** The id of the header button that opens a panel. */
export const sidePanelToggleId = (panelId: string) => `${panelId}-toggle`;

/** What the frame (`SidePanel`) tells the content it holds, for its bands. */
export interface PanelFrame {
  enlarged: boolean;
  /** What the panel is about, named by the band while it covers the page's title. */
  subject: ReactNode;
  /** Absent in the phone's sheet, which has one size. */
  onEnlargedChange?: ((enlarged: boolean) => void) | undefined;
  onClose: () => void;
  /**
   * Act on the page from inside the panel, once it is in reach: from its normal size, or once the
   * phone's sheet has closed. The focus is then the action's to place.
   */
  reachPage: (act: () => void) => void;
}

const PanelFrameContext = createContext<PanelFrame | null>(null);

export const PanelFrameProvider = PanelFrameContext.Provider;

const PanelWideContext = createContext(false);

export const PanelWideProvider = PanelWideContext.Provider;

/** The panel holds a list and what is read of its active line side by side (`PanelColumns`). */
export const usePanelWide = (): boolean => useContext(PanelWideContext);

/** The frame around the panel's content. */
export function usePanelFrame(): PanelFrame {
  const frame = useContext(PanelFrameContext);
  if (!frame) throw new Error("usePanelFrame must be used within a SidePanel.");
  return frame;
}
