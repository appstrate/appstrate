// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { PanelFrameProvider, type PanelFrame } from "../components/side-panel/panel-frame";

const FRAME: PanelFrame = {
  enlarged: false,
  subject: null,
  onClose: () => {},
  reachPage: (act) => act(),
};

/** `node` as the content of a phone's open panel, without its sheet. */
export const inPanel = (node: ReactNode) => (
  <PanelFrameProvider value={FRAME}>{node}</PanelFrameProvider>
);
