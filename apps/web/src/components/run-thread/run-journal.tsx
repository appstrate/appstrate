// SPDX-License-Identifier: Apache-2.0

import type { EnrichedRun } from "@appstrate/shared-types";
import { MessageBox } from "./message-box";
import { RunThread } from "./run-thread";
import { ThreadCard } from "./thread-card";
import { useThread } from "./use-thread";

/**
 * The Journal of a run: the thread of its exchange, and the box to go on with it. All its runs are
 * drawn alike, and the box follows the last one: which of them the page is of moves nothing.
 */
export function RunJournal({ run, agentName }: { run: EnrichedRun; agentName: string }) {
  const thread = useThread(run);
  return (
    <ThreadCard>
      <RunThread run={run} thread={thread} />
      <MessageBox run={run} thread={thread} agentName={agentName} />
    </ThreadCard>
  );
}
