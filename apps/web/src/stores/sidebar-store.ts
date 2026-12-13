// SPDX-License-Identifier: Apache-2.0

import type { CSSProperties } from "react";
import { create } from "zustand";
import { SIDEBAR_WIDTH_PX } from "@appstrate/ui/components/sidebar";
import {
  LOCAL_STORAGE_KEYS,
  createLocalStore,
  scalarCodec,
  type LocalStorageEntry,
} from "@appstrate/ui/local-storage";
import { createPanelWidthStore } from "./panel-width-store";
import { persistedScalar } from "./persisted-scalar-store";

/** Sidebar open state, persisted. One store PER PRODUCT so the chat never re-folds Studio's. */
function createSidebarStore(entry: LocalStorageEntry) {
  const stored = createLocalStore(
    entry,
    scalarCodec((raw) => raw !== "false"),
  );
  return create(persistedScalar(stored, "open", "setOpen"));
}

export const useSidebarStore = createSidebarStore(LOCAL_STORAGE_KEYS.sidebar);
export const useChatSidebarStore = createSidebarStore(LOCAL_STORAGE_KEYS.chatSidebar);

/**
 * The shell bars' desktop width bounds, in px: the Work sidebar's and the Account and Organization
 * rails', one width for all of them. The default is the design system's (`SIDEBAR_WIDTH_PX`), so
 * nothing moves for someone who never drags. `viewportPercent` caps it on a narrow window, so the
 * page keeps its room; never below the default, which never shrinks.
 */
export const SIDEBAR_WIDTH = {
  min: 200,
  default: SIDEBAR_WIDTH_PX,
  max: 360,
  viewportPercent: 30,
} as const;

/** The widest the bars may be in a window this wide: `min(max, max(default, 30% of it))`. */
export function sidebarMaxWidth(viewportWidth: number): number {
  const { default: base, max, viewportPercent } = SIDEBAR_WIDTH;
  return Math.min(max, Math.max(base, (viewportWidth * viewportPercent) / 100));
}

export function clampSidebarWidth(width: number, max: number = SIDEBAR_WIDTH.max): number {
  return Math.min(Math.max(width, SIDEBAR_WIDTH.min), max);
}

/**
 * The `--sidebar-width` every shell bar reads, set on the shell's root: the chosen width (null =
 * the default) under the same cap as `sidebarMaxWidth`, in CSS, so a width stored in a wider window
 * follows the window's resizes without a listener.
 */
export function sidebarWidthStyle(width: number | null): CSSProperties {
  const { default: base, viewportPercent } = SIDEBAR_WIDTH;
  return {
    "--sidebar-width": `min(${width ?? base}px, max(${base}px, ${viewportPercent}vw))`,
  } as CSSProperties;
}

/** The shell bars' width, one for every shell, remembered per browser. */
export const useSidebarWidthStore = createPanelWidthStore(
  LOCAL_STORAGE_KEYS.sidebarWidth,
  clampSidebarWidth,
);
