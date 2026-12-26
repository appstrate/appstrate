// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import type { TranscriptFilter } from "@appstrate/ui/transcript/rows";

/**
 * The search and the filters of a run's Journal. They act on one run, from what its address asks for
 * (`initialFilter`): `address`, its page and the tab, starts them again.
 */
export function useJournalNarrowing(address: string, initialFilter: TranscriptFilter | undefined) {
  const [query, setQuery] = useState("");
  const [filters, setFilters] = useState<string[]>([]);
  const [startedFor, setStartedFor] = useState<string | null>(null);
  const start = `${address} ${initialFilter ?? ""}`;
  if (startedFor !== start) {
    setStartedFor(start);
    setQuery("");
    setFilters(initialFilter ? [initialFilter] : []);
  }
  return {
    query,
    setQuery,
    filters,
    setFilters,
    narrowed: filters.length > 0 || query.trim().length > 0,
    reset: () => {
      setQuery("");
      setFilters([]);
    },
  };
}

export type JournalNarrowing = ReturnType<typeof useJournalNarrowing>;
