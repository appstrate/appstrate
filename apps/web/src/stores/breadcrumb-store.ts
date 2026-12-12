// SPDX-License-Identifier: Apache-2.0

/**
 * The trail the shell header renders. Pages DECLARE breadcrumbs, the header
 * draws them once. The slot remembers its writer and a writer clears it on
 * unmount only while it still owns it.
 */
import { useEffect, useId } from "react";
import { createStore } from "zustand/vanilla";

export interface BreadcrumbEntry {
  label: string;
  href?: string;
  /** The header draws an empty slot; the page fills it via `ShellTrailContent` (a portal keeps the page's context). */
  slot?: true;
}

interface Slot {
  owner: string | null;
  entries: BreadcrumbEntry[];
}

interface BreadcrumbState {
  page: Slot;
  publish: (owner: string, entries: BreadcrumbEntry[]) => void;
  clear: (owner: string) => void;
}

const EMPTY: Slot = { owner: null, entries: [] };

function sameEntries(a: BreadcrumbEntry[], b: BreadcrumbEntry[]): boolean {
  return (
    a.length === b.length &&
    a.every((entry, i) => {
      const other = b[i]!;
      return entry.label === other.label && entry.href === other.href && entry.slot === other.slot;
    })
  );
}

export const breadcrumbStore = createStore<BreadcrumbState>((set, get) => ({
  page: EMPTY,
  publish: (owner, entries) => {
    const slot = get().page;
    if (slot.owner === owner && sameEntries(slot.entries, entries)) return;
    set({ page: { owner, entries } });
  },
  clear: (owner) => {
    if (get().page.owner === owner) set({ page: EMPTY });
  },
}));

/** Publishes `entries` on every render (callers rebuild the array, hence no dependency list); unchanged entries are a no-op. */
export function useBreadcrumb(entries: BreadcrumbEntry[]) {
  const owner = useId();
  const { publish, clear } = breadcrumbStore.getState();
  useEffect(() => {
    publish(owner, entries);
  });
  useEffect(() => () => clear(owner), [clear, owner]);
}
