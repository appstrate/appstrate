// SPDX-License-Identifier: Apache-2.0

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { asRecord } from "@appstrate/core/safe-json";
import { isTerminalRunStatus } from "@appstrate/ui/transcript/run-call";
import { isWritten } from "@appstrate/ui/composer/drafts";
import { placeFor } from "@appstrate/ui/composer/files";
import { addressesIn, unknownAt } from "@appstrate/ui/files/uploads";
import type { AgentDetail, EnrichedRun } from "@appstrate/shared-types";
import { $api } from "../../api/client";
import { useCancelRun, useRunLauncher } from "../../hooks/use-mutations";
import { useSpaceReadScope } from "../../hooks/use-org-scope";
import { packageDetailQueryOptions } from "../../hooks/use-packages";
import { usePermissions, useWritesInChat } from "../../hooks/use-permissions";
import { useReplyToRun } from "../../hooks/use-reply-to-run";
import { useRerun } from "../../hooks/use-rerun";
import { useCanReach } from "../../hooks/use-can-reach";
import { useChatPath, useCurrentOrgId, useStudioPath } from "../../hooks/use-scope";
import { chatStartRest, type SpaceId } from "../../lib/addresses";
import { launchTakes } from "../../lib/agent-input";
import { mayDiscuss } from "../../lib/run-exchange";
import { gaveAnswer, rerunDraftKey, saidAgain } from "../../lib/run-launch";
import { replayVersion } from "../../lib/version-selector";
import { drafts } from "../../stores/composer-drafts";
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
  const { can } = usePermissions();
  const qc = useQueryClient();
  const orgId = useCurrentOrgId();
  const files = useSpaceReadScope("files:read", run.spaceId);
  const given = asRecord(run.input);
  const review = useMutation({
    mutationFn: async () => {
      const [launched, listed] = await Promise.all([
        // The form asks what the version it launches takes, which is not always the one the page shows.
        qc.fetchQuery(
          packageDetailQueryOptions(
            "agent",
            { orgId, spaceId: run.spaceId },
            packageId,
            replayVersion(run.version_ref, agent?.home_writable),
          ),
        ),
        // Only for what the files of its fields are called: the form opens without.
        files.enabled && addressesIn(Object.values(given).flat()).length > 0
          ? qc
              .fetchQuery({
                ...$api.queryOptions("get", "/api/files", {
                  params: { query: { runId: run.id, limit: 100 }, header: files.header },
                }),
                retry: false,
              })
              .catch(() => undefined)
          : undefined,
      ]);
      return {
        agent: launched,
        stored: listed?.data.map(({ uri, name, mime, size }) => ({ uri, name, type: mime, size })),
      };
    },
  });
  const launcher = useRunLauncher(packageId, review.reset);
  const { mayRerun, refusal: rerunRefusal, rerun } = useRerun(run, agent, launcher);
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
  const reviewsInput = can("agents:read") && !gaveAnswer(run);
  const canRerun = mayRerun && !!agent;
  const draftKey = rerunDraftKey(run.id);
  const openForm = () =>
    review.mutate(undefined, {
      onSuccess: ({ agent, stored }) => {
        const { message, parameters } = launchTakes(agent, !!run.previous_response_id);
        if (!message || isWritten(drafts.get(draftKey))) return;
        drafts.put(draftKey, saidAgain(run));
        for (const key of parameters.files) {
          const files = addressesIn(given[key]).map(
            (uri) => stored?.find((file) => file.uri === uri) ?? unknownAt(uri),
          );
          drafts.put(draftKey, { text: "", files, place: placeFor(packageId, key) });
        }
      },
    });

  return (
    <>
      <RunHeaderActions
        toChat={toChat}
        onReply={run.can_reply ? () => reply.mutate(run.id) : undefined}
        replyPending={reply.isPending}
        canRerun={canRerun}
        rerunRefusal={rerunRefusal}
        // Hidden for remote-origin runs: the process runs on the caller's
        // host and the platform cannot signal it.
        canCancel={isRunning && run.runOrigin !== "remote" && can("runs:cancel")}
        rerunPending={review.isPending || launcher.isPending}
        cancelPending={cancelRun.isPending}
        onRerun={() => {
          if (reviewsInput) openForm();
          // A runner is served only part of the input, which a form would send as the whole, and an
          // answer is given again as it was: the server replays the run's own.
          else rerun();
        }}
        onCancel={() => cancelRun.mutate({ id: run.id, spaceId: run.spaceId })}
      />
      {mayRerun && agentLoading && <DeedSkeleton className="w-28 max-sm:w-8 @max-xl/bar:w-8" />}
      {review.data && (
        <RunModal
          open={reviewsInput && canRerun && !rerunRefusal}
          onClose={review.reset}
          agent={review.data.agent}
          spaceId={run.spaceId}
          replayed={run}
          stored={review.data.stored}
          onSubmit={rerun}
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
