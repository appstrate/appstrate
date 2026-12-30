// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { isTerminalRunStatus } from "@appstrate/ui/transcript/run-call";
import type { AgentDetail, EnrichedRun } from "@appstrate/shared-types";
import { agentLaunchRefusal } from "../../hooks/use-agent-readiness";
import { useCancelRun, useRunLauncher } from "../../hooks/use-mutations";
import { usePermissions, useWritesInChat } from "../../hooks/use-permissions";
import { useReplyToRun } from "../../hooks/use-reply-to-run";
import { useCanReach } from "../../hooks/use-can-reach";
import { useChatPath, useCurrentSpaceId, useStudioPath } from "../../hooks/use-scope";
import { chatStartRest, type SpaceId } from "../../lib/addresses";
import { mayDiscuss } from "../../lib/run-conversation";
import { gaveAnswer, replayLaunch } from "../../lib/run-launch";
import { turnReplayRefusal } from "../../lib/run-turns";
import { authStore } from "../../stores/auth-store";
import { RunLaunchRecovery } from "../run-launch-recovery";
import { RunModal } from "../run-modal";
import { DeedSkeleton } from "../skeleton-line";
import { RunHeaderActions } from "./run-header-actions";

/**
 * What the reader does to a run from the head of its page: go to the chat with it, reply, re-run,
 * cancel. Keyed by the run: what one was asked for, or refused, is not the next one's.
 */
export function RunActions({
  run,
  packageId,
  agent,
  agentLoading,
}: {
  run: EnrichedRun;
  packageId: string;
  /** Its agent, once it is read; none for an inline run. */
  agent: AgentDetail | undefined;
  /** It is on its way: the re-run it may allow has its place meanwhile. */
  agentLoading: boolean;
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
  const chat = useChatPath();
  const studio = useStudioPath();
  const canReach = useCanReach();
  const writesInChat = useWritesInChat();
  // The reader's conversation with its agent it is a message of, else the one it may start.
  const withAgent = run.agent_conversation_id
    ? { href: chat(run.agent_conversation_id), label: t("run.openInChat") }
    : writesInChat && mayDiscuss(run)
      ? {
          href: studio(chatStartRest(run.id), run.spaceId as SpaceId),
          label: t("run.discussInChat"),
        }
      : undefined;
  const toChat = run.message_session_id
    ? { href: chat(run.message_session_id, "all"), label: t("run.openConversation") }
    : withAgent && canReach(withAgent.href)
      ? withAgent
      : undefined;
  const isRunning = !isTerminalRunStatus(run.status);
  const reviewsInput = canReadAgent && !gaveAnswer(run);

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
  const mayRerun =
    !isRunning &&
    !run.package_ephemeral &&
    // A message is sent again from its conversation.
    !run.message_session_id &&
    permissionsReady &&
    can("agents:run");
  const canRerun = mayRerun && !!agent;

  return (
    <>
      <RunHeaderActions
        toChat={toChat}
        onReply={run.can_reply ? () => reply.mutate(run.id) : undefined}
        replyPending={reply.isPending}
        canRerun={canRerun}
        rerunRefusal={rerunRefusal ? t(rerunRefusal) : null}
        // Hidden for remote-origin runs: the process runs on the caller's
        // host and the platform cannot signal it.
        canCancel={isRunning && run.runOrigin !== "remote" && can("runs:cancel")}
        rerunPending={launcher.isPending}
        cancelPending={cancelRun.isPending}
        onRerun={() => {
          if (reviewsInput) setRerunRequested(true);
          // A runner is served only part of the input, which a form would send as the whole, and an
          // answer is given again as it was: the server replays the run's own.
          else launcher.launch(replayLaunch(run, agent?.home_writable), spaceId);
        }}
        onCancel={() => cancelRun.mutate({ id: run.id, spaceId: run.spaceId })}
      />
      {mayRerun && agentLoading && <DeedSkeleton className="w-28 max-sm:w-8 @max-xl/bar:w-8" />}
      {agent && reviewsInput && (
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
