// SPDX-License-Identifier: Apache-2.0

import type { PinConnectionEntry } from "../../lib/connection-set";

/**
 * A pin's connections (`pinConnectionEntries`), a missing one in the warning tone: no longer shared
 * or deleted, it refuses every run of the agent.
 */
export function PinConnectionNames({ entries }: { entries: readonly PinConnectionEntry[] }) {
  return (
    <>
      {entries.map((entry, i) => (
        <span key={entry.id}>
          {i > 0 && " · "}
          {entry.missing ? <span className="text-warning">{entry.label}</span> : entry.label}
        </span>
      ))}
    </>
  );
}
