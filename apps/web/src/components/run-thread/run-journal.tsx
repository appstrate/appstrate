// SPDX-License-Identifier: Apache-2.0

import type { EnrichedRun } from "@appstrate/shared-types";
import { isInFlight } from "../../lib/run-timeline";
import { MessageBox } from "./message-box";
import { RunningSubRuns } from "./running-sub-runs";
import { RunThread, type JournalPanel } from "./run-thread";
import { useThread } from "./use-thread";

/**
 * The Journal of a run, the page itself: the thread of its exchange, which scrolls, over its foot, the
 * band of the sub-runs that go and the box to go on with it. All its runs are drawn alike, and the foot
 * follows the last one: which of them the page is of moves nothing.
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
  const last = thread.turns[thread.turns.length - 1]!.message;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <RunThread run={run} thread={thread} panel={panel} />
      <div className="relative shrink-0">
        {isInFlight(last) && (
          // Its tree is on the Overview.
          <RunningSubRuns run={last} onSeeAll={panel.onOpenTab(last, "overview")} />
        )}
        <MessageBox run={run} thread={thread} agentName={agentName} />
      </div>
    </div>
  );
}
