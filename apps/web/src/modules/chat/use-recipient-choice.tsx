// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { useMessageSpace } from "../../hooks/use-message-space";
import { RecipientLine } from "./recipient-line";
import { useRecipients, type ChosenAgent, type OfferedAgent } from "./use-recipients";

/**
 * The line « À : » of each box a new conversation is written in, and the step that asks for the
 * space of an agent offered in several (`step`: outside the boxes, whose form would take its
 * events).
 */
export function useRecipientChoice({
  enabled,
  arrived,
  onChoose,
}: {
  enabled: boolean;
  /** The box on screen is that of a recipient just chosen. */
  arrived: boolean;
  onChoose: (agent: { packageId: string; spaceId: string } | null) => void;
}): { lineFor: (current: ChosenAgent | null, disabled?: boolean) => ReactNode; step: ReactNode } {
  const recipients = useRecipients({ enabled });
  const messageSpace = useMessageSpace();

  const choose = (current: ChosenAgent | null, agent: OfferedAgent | null) => {
    if (!agent) return onChoose(null);
    const { packageId, name, spaceIds } = agent;
    messageSpace.choose({
      agentName: name,
      spaceIds,
      opensOn: current?.packageId === packageId ? current.spaceId : null,
      onPick: (spaceId) => onChoose({ packageId, spaceId }),
    });
  };

  return {
    lineFor: (current, disabled) => (
      <RecipientLine
        {...recipients}
        current={current}
        arrived={arrived}
        disabled={disabled}
        onChoose={(agent) => choose(current, agent)}
      />
    ),
    step: messageSpace.node,
  };
}
