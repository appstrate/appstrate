// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { NewMessage, RecipientSlot } from "@appstrate/module-chat/ui";
import { useSpaceStep } from "../../hooks/use-space-step";
import { useSpaces } from "../../hooks/use-spaces";
import { RecipientLine } from "./recipient-line";
import { useRecipients, type OfferedAgent, type RecipientAgent } from "./use-recipients";

type Current = RecipientAgent & { spaceId: string };

/**
 * The line « À : » of each box a new conversation is written in, and the step that asks for the
 * space of an agent offered in several (`step`: outside the boxes, whose form would take its
 * events). `onChoose` is given what is written in the box left.
 */
export function useRecipientChoice({
  enabled,
  arrived,
  onChoose,
}: {
  enabled: boolean;
  /** The box on screen is that of a recipient just chosen. */
  arrived: boolean;
  onChoose: (agent: { packageId: string; spaceId: string } | null, message: NewMessage) => void;
}): { lineFor: (current: Current | null) => RecipientSlot; step: ReactNode } {
  const { t } = useTranslation("chat");
  const recipients = useRecipients({ enabled });
  const { data: spaces } = useSpaces();
  const { ask, node } = useSpaceStep();

  const choose = (current: Current | null, agent: OfferedAgent | null, take: () => NewMessage) => {
    if (!agent) return onChoose(null, take());
    const { packageId, spaceIds } = agent;
    const writeIn = (spaceId: string) => onChoose({ packageId, spaceId }, take());
    if (spaceIds.length === 1) return writeIn(spaceIds[0]!);
    ask({
      spaces: (spaces ?? []).filter(({ id }) => spaceIds.includes(id)),
      title: t("recipient.space.title", { agent: agent.name }),
      confirm: t("recipient.space.confirm"),
      ownerSpaceId: current?.packageId === packageId ? current.spaceId : null,
      onPick: writeIn,
    });
  };

  return {
    lineFor: (current) =>
      function recipientLine({ take, disabled }) {
        return (
          <RecipientLine
            {...recipients}
            current={current}
            arrived={arrived}
            disabled={disabled}
            onChoose={(agent) => choose(current, agent, take)}
          />
        );
      },
    step: node,
  };
}
