// SPDX-License-Identifier: Apache-2.0

import type { AgentInteractionMode } from "@appstrate/core/validation";
import type { AgentDetail } from "@appstrate/shared-types";
import { actingSpaces, type ListedSpace } from "./space-lists";

/** What decides whether the chat can be opened on an agent. */
export interface AgentTalk {
  interactionMode?: AgentInteractionMode | null;
  /** The chat's commands list published agents only. */
  published?: boolean;
  /** The spaces the agent is active in. */
  spaceIds?: readonly string[];
}

/**
 * The spaces where « Discuter » opens the chat on an agent; none: its main button is « Lancer ».
 * Those where it is active, the reader may run it and the chat acts for them, narrowed to
 * `hereSpaceId` when a space is selected. What only holds a run back (a missing connection, no
 * model, an empty prompt) is not asked: the chat opens all the same.
 */
export function discussSpaces(
  { interactionMode, published, spaceIds }: AgentTalk,
  {
    chatReachable,
    hereSpaceId,
    spaces,
  }: {
    chatReachable: boolean;
    /** The selected space, `null` in « Tous les espaces ». */
    hereSpaceId: string | null;
    /** The reader's spaces, undefined until known. */
    spaces: readonly ListedSpace[] | undefined;
  },
): string[] {
  if (!chatReachable || interactionMode !== "conversation" || !published) return [];
  return actingSpaces(spaces)
    .filter(
      (space) =>
        space.permissions.includes("agents:run") &&
        spaceIds?.includes(space.id) &&
        (hereSpaceId === null || space.id === hereSpaceId),
    )
    .map((space) => space.id);
}

/** {@link AgentTalk} of an agent's detail: its author reads the draft, whose versions say it is published. */
export function agentTalk(detail: AgentDetail): AgentTalk {
  return {
    interactionMode: detail.interaction_mode,
    published:
      detail.source === "system" ||
      detail.definition === "published" ||
      (detail.version_count ?? 0) > 0,
    spaceIds: detail.space_ids,
  };
}
