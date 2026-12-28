// SPDX-License-Identifier: Apache-2.0

import type { EnrichedRun } from "@appstrate/shared-types";
import { MessageBox } from "./message-box";
import { RunThread, type JournalPanel } from "./run-thread";
import { useThread } from "./use-thread";

/**
 * The Journal of a run, the page itself: the thread of its exchange, which scrolls, over its foot, the
 * box to go on with it. All its runs are drawn alike, and the box follows the last one: which of them
 * the page is of moves nothing.
 */
export function RunJournal({
  run,
  agentName,
  panel,
}: {
  run: EnrichedRun;
  agentName: string;
  panel: JournalPanel;
}) {
  const thread = useThread(run);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <RunThread run={run} thread={thread} panel={panel} />
      <div className="shrink-0">
        <MessageBox run={run} thread={thread} agentName={agentName} />
      </div>
    </div>
  );
}
