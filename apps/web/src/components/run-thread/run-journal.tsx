// SPDX-License-Identifier: Apache-2.0

import { unreadAbove } from "../../lib/conversation-thread";
import { isInFlight } from "../../lib/run-timeline";
import { ConversationDropArea } from "./drop-area";
import { ShownRun } from "./exchange-scope";
import { MessageBox } from "./message-box";
import { RunningSubRuns } from "./running-sub-runs";
import { RunThread } from "./run-thread";

/**
 * An exchange with an agent, on a run's page as in the chat: its `thread`, which scrolls, over its
 * foot, the band of the sub-runs that go and the box to go on with it. All its runs are drawn alike,
 * and the foot follows the last one: which is selected moves nothing. Opening it reads the last one,
 * and the one selected, whose own read alone clears its failure from the bell.
 */
export function RunJournal({
  agentName,
  ...journal
}: Parameters<typeof RunThread>[0] & { agentName: string }) {
  const { thread, panel, selected } = journal;
  const { last, turns } = thread;
  // In the chat, the last one.
  const own = selected ?? last.id;
  const shown = new Set([own, last.id]);
  return (
    <ConversationDropArea className="flex min-h-0 flex-1 flex-col">
      {[...shown].map((id) => (
        <ShownRun
          key={id}
          runId={id}
          live={id === own}
          unreadAbove={unreadAbove(turns, id, shown)}
        />
      ))}
      <RunThread {...journal} />
      <div className="relative shrink-0">
        {isInFlight(last) && (
          // Its tree is on the Overview.
          <RunningSubRuns run={last} onSeeAll={panel.onOpenTab(last, "overview")} />
        )}
        <MessageBox thread={thread} agentName={agentName} />
      </div>
    </ConversationDropArea>
  );
}
