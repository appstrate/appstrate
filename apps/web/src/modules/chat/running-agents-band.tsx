// SPDX-License-Identifier: Apache-2.0

import type { Dispatch } from "react";
import { useTranslation } from "react-i18next";
import { AgentLine, type AgentOpening } from "../../components/agent-line";
import { RunningBand } from "../../components/running-band";
import type { TreeRun } from "../../hooks/use-run-tree";
import type { ConversationSidebarAction } from "./conversation-sidebar-state";
import { useConversationAgentNames, useConversationGoingLaunches } from "./use-conversation-lists";

/**
 * Stands on the composer while agents the conversation launched go, whether the assistant answers
 * or waits for them: a line opens its agent's page in the context panel. `count` is the
 * conversation's own (`active_runs`): the runs are read for the rest, by a reader who may.
 */
export function RunningAgentsBand({
  conversationId,
  count,
  dispatch,
}: {
  conversationId: string;
  count: number;
  dispatch: Dispatch<ConversationSidebarAction>;
}) {
  const { t } = useTranslation("chat");
  return (
    <RunningBand
      testId="chat-running-agents"
      count={count}
      runs={useConversationGoingLaunches(conversationId)}
      words={{
        running: t("agentsBand.running", { count }),
        seeAll: t("agentsBand.seeAll", { count }),
      }}
      onSeeAll={() => dispatch({ type: "select-tab", tab: "agents" })}
    >
      {(runs) => (
        <RunningAgents
          runs={runs}
          opening={{
            onOpen: ({ id }) => dispatch({ type: "show-page", page: { kind: "agent", id } }),
          }}
        />
      )}
    </RunningBand>
  );
}

function RunningAgents({ runs, opening }: { runs: readonly TreeRun[]; opening: AgentOpening }) {
  const names = useConversationAgentNames(true);
  return runs.map((run) => <AgentLine key={run.id} run={run} names={names} opening={opening} />);
}
