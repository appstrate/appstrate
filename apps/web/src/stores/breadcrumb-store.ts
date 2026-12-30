// SPDX-License-Identifier: Apache-2.0

/**
 * The trail the shell header renders. Pages DECLARE breadcrumbs, the header
 * draws them once. The store remembers the trail's writer, and a writer clears it on
 * unmount only while it still owns it.
 */
import { useEffect, useId } from "react";
import { createStore } from "zustand/vanilla";

/** An agent, as its tile draws it (`PackageIcon`). */
interface CrumbAgent {
  id: string;
  name?: string;
  icon?: string | null;
  color?: string | null;
}

export interface BreadcrumbEntry {
  label: string;
  href?: string;
  /** The header draws an empty slot; the page fills it via `ShellTrailContent` (a portal keeps the page's context). */
  slot?: true;
  /**
   * The agent an ancestor names: its tile stands before its name, and alone where the header has no
   * room for the ancestors. `null` while it loads.
   */
  agent?: CrumbAgent | null;
  /** An agent whose tile leaves a narrow header too: the title needs its room. */
  leavesNarrow?: boolean;
}

interface BreadcrumbState {
  /** The page that published the trail, `null` when none holds it. */
  owner: string | null;
  entries: BreadcrumbEntry[];
  publish: (owner: string, entries: BreadcrumbEntry[]) => void;
  clear: (owner: string) => void;
}

function sameEntries(a: BreadcrumbEntry[], b: BreadcrumbEntry[]): boolean {
  return (
    a.length === b.length &&
    a.every((entry, i) => {
      const other = b[i]!;
      return (
        entry.label === other.label &&
        entry.href === other.href &&
        entry.slot === other.slot &&
        entry.leavesNarrow === other.leavesNarrow &&
        JSON.stringify(entry.agent) === JSON.stringify(other.agent)
      );
    })
  );
}

export const breadcrumbStore = createStore<BreadcrumbState>((set, get) => ({
  owner: null,
  entries: [],
  publish: (owner, entries) => {
    const held = get();
    if (held.owner === owner && sameEntries(held.entries, entries)) return;
    set({ owner, entries });
  },
  clear: (owner) => {
    if (get().owner === owner) set({ owner: null, entries: [] });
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
