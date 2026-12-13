// SPDX-License-Identifier: Apache-2.0

import { useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { PanelResizeHandle } from "@/components/panel-resize";
import {
  SIDEBAR_WIDTH,
  clampSidebarWidth,
  sidebarMaxWidth,
  useSidebarWidthStore,
} from "@/stores/sidebar-store";

function subscribeToResize(onChange: () => void) {
  window.addEventListener("resize", onChange);
  return () => window.removeEventListener("resize", onChange);
}

const readWindowWidth = () => window.innerWidth;

/** The window's width, live. */
function useWindowWidth(): number {
  // Also the server snapshot: the shells' tests render it to a string.
  return useSyncExternalStore(subscribeToResize, readWindowWidth, readWindowWidth);
}

/**
 * The right edge of a shell's bar (the Work sidebar, the Account and Organization rails), dragged to
 * widen or narrow it: one width for every shell (`useSidebarWidthStore`, the `--sidebar-width` the
 * shell sets on its root), remembered per browser; double-click resets it. Drawn under a fine
 * pointer from `md` up only: below it there is no bar beside the page, and a touch screen has no
 * edge to drag. The bar is its containing block (`relative`, or `fixed` for the sidebar) and never
 * scrolls, so the handle spans its whole height. It straddles the bar's border.
 */
export function ShellBarResizeHandle({ controls }: { controls: string }) {
  const { t } = useTranslation();
  const width = useSidebarWidthStore((store) => store.width);
  const setLive = useSidebarWidthStore((store) => store.setLive);
  const commit = useSidebarWidthStore((store) => store.commit);
  const setDragging = useSidebarWidthStore((store) => store.setDragging);
  const max = sidebarMaxWidth(useWindowWidth());
  return (
    <PanelResizeHandle
      edge="right"
      controls={controls}
      label={t("nav.resizeSidebar")}
      width={Math.min(width ?? SIDEBAR_WIDTH.default, max)}
      min={SIDEBAR_WIDTH.min}
      max={max}
      clamp={(next) => clampSidebarWidth(next, max)}
      onLive={setLive}
      onCommit={commit}
      onDraggingChange={setDragging}
      className="desktop-pointer:block -right-0.5 hidden"
    />
  );
}
