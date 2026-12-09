// SPDX-License-Identifier: Apache-2.0

import { createStore } from "zustand/vanilla";

interface PageSpaceState {
  /** The page the reader made the pick on; another page reads no pick. */
  pathname: string | null;
  spaceId: string | null;
  pick: (pathname: string, spaceId: string) => void;
}

/**
 * The space picked on « Tous les espaces »' current page, shared by the page's split buttons. Not
 * persisted, and tied to the page it was made on, so it falls back to the default on every other.
 */
export const pageSpaceStore = createStore<PageSpaceState>()((set) => ({
  pathname: null,
  spaceId: null,
  pick: (pathname, spaceId) => set({ pathname, spaceId }),
}));
