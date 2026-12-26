// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { isTerminalRunStatus } from "@appstrate/ui/transcript/run-call";
import type { AgentDetail, EnrichedRun } from "@appstrate/shared-types";
import { agentLaunchRefusal } from "../../hooks/use-agent-readiness";
import { useCancelRun, useRunLauncher } from "../../hooks/use-mutations";
import { usePermissions } from "../../hooks/use-permissions";
import { useReplyToRun } from "../../hooks/use-reply-to-run";
import { useCurrentSpaceId } from "../../hooks/use-scope";
import { replayLaunch } from "../../lib/run-launch";
import { turnReplayRefusal } from "../../lib/run-turns";
import { authStore } from "../../stores/auth-store";
import { RunLaunchRecovery } from "../run-launch-recovery";
import { RunModal } from "../run-modal";
import { RunHeaderActions } from "./run-header-actions";

/**
 * What the reader does to a run from the head of its page: reply, re-run, cancel. Keyed by the run:
 * what one was asked for, or refused, is not the next one's.
 */
export function RunActions({
  run,
  packageId,
  agent,
  asks,
  onAnswer,
}: {
  run: EnrichedRun;
  packageId: string;
  /** Its agent, once it is read; none for an inline run. */
  agent: AgentDetail | undefined;
  /** The card of its question is on screen, and says what its reader may do. */
  asks: boolean;
  /** Leads to that card, for who answers there. */
  onAnswer: (() => void) | undefined;
}) {
  const { t } = useTranslation("agents");
  const spaceId = useCurrentSpaceId();
  const { can, ready: permissionsReady } = usePermissions();
  const canReadAgent = can("agents:read");
  const viewerId = useStore(authStore, (s) => s.user?.id);
  const [rerunRequested, setRerunRequested] = useState(false);
  // A re-run runs where the run ran: its own space (the page's read space under all).
  const launcher = useRunLauncher(packageId);
  const cancelRun = useCancelRun();
  const reply = useReplyToRun();
  const isRunning = !isTerminalRunStatus(run.status);

  // Only the caller that executes the run's external tools can send them, or their results, again.
  const clientToolsRefusal = run.client_tools === null ? null : "run.rerunClientTools";
  // The server replays an input for who may read it, or launched the run.
  const inputUnreadable = !canReadAgent && run.userId !== viewerId;
  // An agent that ran here may take no launch any more: said before the click.
  const rerunRefusal = agent
    ? (agentLaunchRefusal(agent) ??
      clientToolsRefusal ??
      (inputUnreadable ? "run.rerunInputUnreadable" : turnReplayRefusal(run, agent)))
    : null;
  const canRerun =
    !isRunning &&
    !run.package_ephemeral &&
    // A message is sent again from its conversation.
    !run.message_session_id &&
    !!agent &&
    permissionsReady &&
    can("agents:run");

  const onReply = onAnswer ?? (run.can_reply ? () => reply.mutate(run.id) : undefined);
  return (
    <>
      <RunHeaderActions
        onReply={asks ? undefined : onReply}
        replyPending={reply.isPending}
        canRerun={canRerun}
        rerunRefusal={rerunRefusal ? t(rerunRefusal) : null}
        // Hidden for remote-origin runs: the process runs on the caller's
        // host and the platform cannot signal it.
        canCancel={isRunning && run.runOrigin !== "remote" && can("runs:cancel")}
        rerunPending={launcher.isPending}
        cancelPending={cancelRun.isPending}
        onRerun={() => {
          if (canReadAgent) setRerunRequested(true);
          // The API conceals resolved input from runners: replay that
          // snapshot server-side, keeping its parameters.
          else launcher.launch(replayLaunch(run, agent?.home_writable, null), spaceId);
        }}
        onCancel={() => cancelRun.mutate({ id: run.id, spaceId: run.spaceId })}
      />
      {agent && canReadAgent && (
        <RunModal
          open={rerunRequested && canRerun && !rerunRefusal}
          onClose={() => setRerunRequested(false)}
          agent={agent}
          onSubmit={(input) =>
            launcher.launch(replayLaunch(run, agent.home_writable, input), spaceId)
          }
          isPending={launcher.isPending}
          initialInput={(run.input as Record<string, unknown>) ?? undefined}
        />
      )}
      <RunLaunchRecovery
        launcher={launcher}
        packageId={packageId}
        integrationEntries={agent?.dependencies.integrations}
      />
    </>
  );
}
