// SPDX-License-Identifier: Apache-2.0

import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import type { NamedConversation } from "@appstrate/module-chat/unread";
import { runReference } from "../../lib/run-title";

/** What to call the agent of a conversation, which may be deleted since. */
export function useConversationAgentName(): (agent: NamedConversation["agent"]) => string {
  const { t } = useTranslation("agents");
  return useCallback(
    ({ display_name, packageId }) => display_name ?? packageId ?? t("runs.deletedAgent"),
    [t],
  );
}

/** What to call a conversation with an agent: its name, else its agent and its run's number. */
export function useAgentConversationName(): (conversation: NamedConversation) => string {
  const agentName = useConversationAgentName();
  return useCallback(
    ({ title, agent, runNumber }) =>
      title ?? runReference(agentName(agent), { runNumber, package_ephemeral: false }),
    [agentName],
  );
}
