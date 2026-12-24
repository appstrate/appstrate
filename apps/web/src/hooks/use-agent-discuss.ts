// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router";
import { discussSpaces, type AgentTalk } from "../lib/agent-discuss";
import { chatHandoffState } from "../lib/creation-handoff";
import { useCanReach } from "./use-can-reach";
import { useChatPath } from "./use-scope";
import { useSpaceAction } from "./use-space-action";
import { useSpaces } from "./use-spaces";
import { useHereSpaceId } from "./use-spans-spaces";

/**
 * « Discuter »: opens a new conversation with the agent chosen in the message box, in the scope the
 * reader is in; nothing is sent. `offered` by {@link discussSpaces}. In « Tous les espaces », an
 * agent offered in several spaces asks which one at the click (`step`).
 */
export function useAgentDiscuss({
  packageId,
  displayName,
  ownerSpaceId,
  ...talk
}: AgentTalk & { packageId: string; displayName: string; ownerSpaceId?: string | null }) {
  const { t } = useTranslation("agents");
  const navigate = useNavigate();
  const chat = useChatPath()();
  const chatReachable = useCanReach()(chat);
  const hereSpaceId = useHereSpaceId();
  const { data: spaces } = useSpaces();
  const among = discussSpaces(talk, { chatReachable, hereSpaceId, spaces });
  const action = useSpaceAction({ permission: "agents:run" }, among, {
    step: {
      title: t("discussStep.title", { name: displayName }),
      confirm: t("discussStep.confirm"),
      preselect: ownerSpaceId ? "owner" : "personal",
      ownerSpaceId,
      excludedReason: t("discussStep.excluded"),
    },
  });
  return {
    offered: among.length > 0,
    disabled: !action.ready || action.pending,
    start: () =>
      action.run((spaceId) =>
        navigate(chat, { state: chatHandoffState({ agent: { packageId, spaceId } }) }),
      ),
    step: action.step,
  };
}
