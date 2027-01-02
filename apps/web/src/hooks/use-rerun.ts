// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { isTerminalRunStatus } from "@appstrate/ui/transcript/run-call";
import type { AgentDetail, EnrichedRun } from "@appstrate/shared-types";
import { replayLaunch, type LaunchContent } from "../lib/run-launch";
import { turnReplayRefusal } from "../lib/run-turns";
import { authStore } from "../stores/auth-store";
import { agentLaunchRefusal } from "./use-agent-readiness";
import type { RunLauncher } from "./use-mutations";
import { usePermissions } from "./use-permissions";

/**
 * « Relancer » on `run`, of `agent` once it is read: whether the reader may, why it would be refused,
 * said before the click, and the launch itself, by `launcher`, which decides where the new run shows.
 */
export function useRerun(
  run: EnrichedRun,
  agent: AgentDetail | undefined,
  launcher: Pick<RunLauncher, "launch">,
) {
  const { t } = useTranslation("agents");
  const { can, ready } = usePermissions();
  const viewerId = useStore(authStore, (s) => s.user?.id);
  // Only the caller that executes the run's external tools can send them, or their results, again.
  const clientToolsRefusal = run.client_tools === null ? null : "run.rerunClientTools";
  // The server replays an input for who may read it, or launched the run.
  const inputUnreadable = !can("agents:read") && run.userId !== viewerId;
  // An agent that ran here may take no launch any more.
  const refusal =
    agent &&
    (agentLaunchRefusal(agent) ??
      clientToolsRefusal ??
      (inputUnreadable ? "run.rerunInputUnreadable" : turnReplayRefusal(run, agent)));
  return {
    mayRerun:
      isTerminalRunStatus(run.status) &&
      !run.package_ephemeral &&
      // A message is sent again from its conversation.
      !run.message_session_id &&
      ready &&
      can("agents:run"),
    refusal: refusal ? t(refusal) : null,
    /** `changed`: what the reader changed of it; the server replays the run's own for the rest. */
    rerun: (changed?: LaunchContent) =>
      launcher.launch(replayLaunch(run, agent?.home_writable, changed), run.spaceId),
  };
}
