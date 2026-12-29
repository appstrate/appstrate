// SPDX-License-Identifier: Apache-2.0

import { isInFlight } from "../../lib/run-timeline";
import { MessageBox } from "./message-box";
import { RunningSubRuns } from "./running-sub-runs";
import { RunThread } from "./run-thread";

/**
 * An exchange with an agent, on a run's page as in the chat: its `thread`, which scrolls, over its
 * foot, the band of the sub-runs that go and the box to go on with it. All its runs are drawn alike,
 * and the foot follows the last one: which is selected moves nothing.
 */
export function RunJournal({
  agentName,
  ...journal
}: Parameters<typeof RunThread>[0] & { agentName: string }) {
  const { thread, panel } = journal;
  const { last } = thread;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <RunThread {...journal} />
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
