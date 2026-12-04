// SPDX-License-Identifier: Apache-2.0

import { createStore } from "zustand/vanilla";
import { isPlainObject } from "@appstrate/core/safe-json";
import { LOCAL_STORAGE_KEYS, createLocalStore, jsonCodec } from "@appstrate/ui/local-storage";

/**
 * Keyed like the remembered space (`rememberedSpaceKey`): per account and org. A stored boolean is
 * the reader's choice; any other value is no choice, which {@link overviewChosen} reads as on.
 */
const persisted = createLocalStore(
  LOCAL_STORAGE_KEYS.overview,
  jsonCodec((value): Record<string, boolean> =>
    isPlainObject(value)
      ? Object.fromEntries(
          Object.entries(value).filter(
            (entry): entry is [string, boolean] => typeof entry[1] === "boolean",
          ),
        )
      : {},
  ),
);

interface OverviewState {
  /** The reader's « Tous les espaces » choice, per account and org: on or off. */
  chosen: Record<string, boolean>;
  set: (key: string, on: boolean) => void;
}

export const overviewStore = createStore<OverviewState>()((set) => ({
  chosen: persisted.read(),
  set: (key, on) => {
    // The persisted map, not this tab's copy: another tab may have written since.
    const chosen = { ...persisted.read(), [key]: on };
    persisted.write(chosen);
    set({ chosen });
  },
}));

/** « Tous les espaces » is what an organization opens on until the reader narrows to a space. */
export function overviewChosen(chosen: Readonly<Record<string, boolean>>, key: string): boolean {
  return chosen[key] !== false;
}
