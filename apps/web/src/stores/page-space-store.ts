// SPDX-License-Identifier: Apache-2.0

import { createStore } from "zustand/vanilla";

interface PageSpaceState {
  pathname: string | null;
  spaceId: string | null;
  pick: (pathname: string, spaceId: string) => void;
}

/** The space picked on a page of « Tous les espaces »: not persisted, read on that page only. */
export const pageSpaceStore = createStore<PageSpaceState>()((set) => ({
  pathname: null,
  spaceId: null,
  pick: (pathname, spaceId) => set({ pathname, spaceId }),
}));
