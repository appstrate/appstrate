// SPDX-License-Identifier: Apache-2.0

import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import type { NewMessage, RecipientSlot } from "@appstrate/module-chat/ui";
import { AgentWelcomeFrame } from "../../components/run-thread/agent-welcome-frame";
import { ConversationDropArea } from "../../components/run-thread/drop-area";
import { MessageForm } from "../../components/run-thread/message-form";
import { useEndMessage, useThreadDrafts } from "../../components/run-thread/thread-drafts";
import { PackageIcon } from "../../components/package-icon";
import { SpaceReadersNote } from "../../components/space-readers";
import { useAgentModelBlocker } from "../../hooks/use-agent-readiness";
import { useSendMessage } from "../../hooks/use-mutations";
import { packageDetailQueryOptions, usePackageDetail } from "../../hooks/use-packages";
import { useCurrentOrgId } from "../../hooks/use-scope";
import { firstMessageParameters, launchInput, type MessageTakes } from "../../lib/agent-input";
import { servedVersion, VERSION_DRAFT } from "../../lib/version-selector";
import { drafts } from "../../stores/composer-drafts";

/**
 * A conversation with an agent before its first message: the agent, and the box that opens it. The
 * agent is the one its page shows this reader, whose definition the message runs.
 */
export function AgentWelcome({
  packageId,
  agentName,
  spaceId,
  recipient,
}: {
  packageId: string;
  agentName: string;
  spaceId: string;
  recipient?: RecipientSlot;
}) {
  const { t } = useTranslation("agents");
  const qc = useQueryClient();
  const orgId = useCurrentOrgId();
  const { data: agent } = usePackageDetail("agent", packageId);
  const input = agent && launchInput(agent.input);
  // An agent that stops taking messages leaves the box as it is: the launch says so.
  const declared = agent?.message ?? null;
  const takes = useMemo<MessageTakes | undefined>(
    () => input && { message: declared, parameters: firstMessageParameters(input) },
    [input, declared],
  );
  const version = agent && servedVersion(agent);
  const blocker = useAgentModelBlocker(packageId);
  const end = useEndMessage();
  const thread = useThreadDrafts();
  const take = (): NewMessage => {
    const { text, files } = drafts.get(thread.getState().draftKey);
    return { text, files: files.flatMap(({ source }) => ("uri" in source ? [] : [source])) };
  };
  // Else the run is recorded at the version the draft is.
  const runsDraft = version === VERSION_DRAFT && agent?.has_unarchived_changes;
  const sender = useSendMessage(
    { packageId, spaceId, version_ref: version, after: null },
    {
      onSent: ({ version_ref }) => {
        end();
        // The box under the run reads the agent at its version, which is the one read here.
        if (version_ref !== version) return;
        qc.setQueryData(
          packageDetailQueryOptions("agent", { orgId, spaceId }, packageId, version).queryKey,
          agent,
        );
      },
    },
  );
  return (
    <ConversationDropArea className="flex min-h-0 flex-1 flex-col">
      <AgentWelcomeFrame
        icon={
          <PackageIcon
            type="agent"
            id={packageId}
            name={agentName}
            icon={agent?.icon}
            color={agent?.color}
          />
        }
        name={agent?.display_name ?? agentName}
        description={agent?.description}
        box={
          <div>
            <MessageForm
              agentName={agentName}
              packageId={packageId}
              spaceId={spaceId}
              takes={takes}
              sender={sender}
              after={null}
              blocked={blocker && t(blocker)}
              note={runsDraft ? t("run.message.draft") : null}
              autoFocus
              head={recipient?.({ take, disabled: sender.isPending })}
            />
            <SpaceReadersNote spaceId={spaceId} />
          </div>
        }
      />
    </ConversationDropArea>
  );
}
