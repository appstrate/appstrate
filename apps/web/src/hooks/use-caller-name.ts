// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { CALLER_LABELS } from "../lib/integration-calls";
import type { IntegrationCall } from "./use-integration-usage";

/** Who made a recorded call: its agent, else its kind of caller and the person behind it. */
export function useCallerName() {
  const { t } = useTranslation("settings");
  return (call: IntegrationCall) => {
    const agent = call.agent_name ?? (call.origin === "agent" ? call.agent_package_id : null);
    if (agent) return agent;
    const label = t(CALLER_LABELS[call.origin], { count: 1 });
    // « Agent supprimé · Marie » would name the agent.
    return call.actor_name && call.origin !== "deleted_agent"
      ? `${label} · ${call.actor_name}`
      : label;
  };
}
