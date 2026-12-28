// SPDX-License-Identifier: Apache-2.0

import { agentTalk } from "../../lib/agent-discuss";
import { AgentMainButton } from "../agent-main-button";
import type { AgentButtonLook } from "../run-agent-button";
import { useAgentPageLaunch } from "./use-agent-page-launch";

/** The main button of the agent page: header and empty runs list render this one. */
export function AgentPageButton({
  packageId,
  ...look
}: { packageId: string } & Omit<AgentButtonLook, "showLabel">) {
  const launch = useAgentPageLaunch(packageId);
  if (!launch.detail) return null;
  return <AgentMainButton {...agentTalk(launch.detail)} {...launch} showLabel {...look} />;
}
