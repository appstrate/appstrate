// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import type { NewMessage, RecipientSlot } from "@appstrate/module-chat/ui";
import { useMessageSpace } from "../../hooks/use-message-space";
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
  const recipients = useRecipients({ enabled });
  const messageSpace = useMessageSpace();

  const choose = (current: Current | null, agent: OfferedAgent | null, take: () => NewMessage) => {
    if (!agent) return onChoose(null, take());
    const { packageId, name, spaceIds } = agent;
    messageSpace.choose({
      agentName: name,
      spaceIds,
      opensOn: current?.packageId === packageId ? current.spaceId : null,
      onPick: (spaceId) => onChoose({ packageId, spaceId }, take()),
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
    step: messageSpace.node,
  };
}
