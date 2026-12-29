// SPDX-License-Identifier: Apache-2.0

import type { Exchange } from "../../hooks/use-run-conversation";
import { isInFlight } from "../../lib/run-timeline";
import { MessageBox } from "./message-box";
import { RunningSubRuns } from "./running-sub-runs";
import { RunThread, type JournalPanel } from "./run-thread";
import { useThread } from "./use-thread";

/**
 * The Journal of a run, the page itself: the thread of its `exchange`, on the branch of the run
 * `selected`, which scrolls, over its foot, the band of the sub-runs that go and the box to go on with
 * it. All its runs are drawn alike, and the foot follows the last one: which is selected moves nothing.
 */
export function RunJournal({
  exchange,
  selected,
  agentName,
  panel,
}: {
  exchange: Exchange;
  selected: string;
  agentName: string;
  panel: JournalPanel;
}) {
  const thread = useThread(exchange, selected);
  const { last } = thread;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <RunThread thread={thread} selected={selected} panel={panel} />
      <div className="relative shrink-0">
        {isInFlight(last) && (
          // Its tree is on the Overview.
          <RunningSubRuns run={last} onSeeAll={panel.onOpenTab(last, "overview")} />
        )}
        <MessageBox thread={thread} agentName={agentName} />
      </div>
    </div>
  );
}
