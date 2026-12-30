// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import type { AgentConversations } from "@appstrate/module-chat/ui";
import type { AgentConversationRow } from "@appstrate/module-chat/unread";
import { useRunPageLink } from "../../hooks/use-run-page-href";
import { runReference } from "../../lib/run-title";

/** A conversation with an agent as its page shows it: `runId` is null until it has a first message. */
export type OpenAgentConversation =
  | AgentConversationRow
  | (Omit<AgentConversationRow, "runId" | "runNumber"> & { runId: null; runNumber: null });

/** What to call the agent of a conversation, which may be deleted since. */
export function useConversationAgentName(): (agent: AgentConversationRow["agent"]) => string {
  const { t } = useTranslation("agents");
  return ({ display_name, packageId }) => display_name ?? packageId ?? t("runs.deletedAgent");
}

/** What the chat asks the shell of its conversations with agents. */
export function useAgentConversations(): AgentConversations {
  const agentName = useConversationAgentName();
  const runPage = useRunPageLink();
  return {
    nameOf: ({ title, agent, runNumber }) =>
      title ?? runReference(agentName(agent), { runNumber, package_ephemeral: false }),
    runLink: ({ runId, spaceId, agent }) => {
      const href = runPage({ id: runId, spaceId, packageId: agent.packageId });
      return href ? <Link to={href} /> : null;
    },
  };
}
