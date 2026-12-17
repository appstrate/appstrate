// SPDX-License-Identifier: Apache-2.0

import { createStore } from "zustand/vanilla";

interface ReadSpaceState {
  pathname: string | null;
  spaceId: string | null;
  fallBackTo: (pathname: string, spaceId: string) => void;
}

/**
 * The space an integration's page of « Tous les espaces » reads in after its first one could not
 * read it (`UnreadableDetail`): not persisted, read on that page only.
 */
export const readSpaceStore = createStore<ReadSpaceState>()((set) => ({
  pathname: null,
  spaceId: null,
  fallBackTo: (pathname, spaceId) => set({ pathname, spaceId }),
}));
