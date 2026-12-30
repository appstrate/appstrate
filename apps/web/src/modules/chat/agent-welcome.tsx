// SPDX-License-Identifier: Apache-2.0

import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import type { NewMessage, RecipientSlot } from "@appstrate/module-chat/ui";
import { rawTextField } from "@appstrate/core/input-resolution";
import { AgentWelcomeFrame } from "../../components/run-thread/agent-welcome-frame";
import { MessageForm } from "../../components/run-thread/message-form";
import {
  useDrawnEnd,
  useMessageDraft,
  useThreadDrafts,
} from "../../components/run-thread/thread-drafts";
import { useOpeningFocus } from "../../components/run-thread/use-opening-focus";
import { PackageIcon } from "../../components/package-icon";
import { SpaceReadersNote } from "../../components/space-readers";
import { useAgentModelBlocker } from "../../hooks/use-agent-readiness";
import { useSendMessage } from "../../hooks/use-mutations";
import { packageDetailQueryOptions, usePackageDetail } from "../../hooks/use-packages";
import { useCurrentOrgId } from "../../hooks/use-scope";
import { firstMessageFields, launchInput } from "../../lib/agent-input";
import { servedVersion, VERSION_DRAFT } from "../../lib/version-selector";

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
  const [openedOn] = useState(() => input && rawTextField(input));
  const fields = useMemo(
    () => input && firstMessageFields(input, rawTextField(input) ?? openedOn ?? ""),
    [input, openedOn],
  );
  const version = agent && servedVersion(agent);
  const blocker = useAgentModelBlocker(packageId);
  const area = useOpeningFocus();
  const { clear } = useMessageDraft();
  const drafts = useThreadDrafts();
  const take = (): NewMessage => {
    const { message, files } = drafts.getState();
    return { text: message, files: files.map(({ file }) => file) };
  };
  // Else the run is recorded at the version the draft is.
  const runsDraft = version === VERSION_DRAFT && agent?.has_unarchived_changes;
  const sender = useSendMessage(
    { packageId, spaceId, version_ref: version, after: null },
    {
      onSent: ({ version_ref }) => {
        clear();
        // The box under the run reads the agent at its version, which is the one read here.
        if (version_ref !== version) return;
        qc.setQueryData(
          packageDetailQueryOptions("agent", { orgId, spaceId }, packageId, version).queryKey,
          agent,
        );
      },
    },
  );
  // It ends on no run: one that comes otherwise than by this message is after what is written.
  useDrawnEnd("", () => false);
  return (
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
            ref={area}
            agentName={agentName}
            packageId={packageId}
            fields={fields}
            sender={sender}
            ready={blocker === null}
            waits={blocker && t(blocker)}
            hint={runsDraft ? t("run.message.draft") : null}
            head={recipient?.({ take, disabled: sender.isPending })}
          />
          <SpaceReadersNote spaceId={spaceId} />
        </div>
      }
    />
  );
}
