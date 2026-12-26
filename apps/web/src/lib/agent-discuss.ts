// SPDX-License-Identifier: Apache-2.0

import type { AgentDetail } from "@appstrate/shared-types";
import { actingSpaces, type ListedSpace } from "./space-lists";

/** What decides whether the chat can be opened on an agent. */
export interface AgentTalk {
  /** The field that holds what a person says to it, `null` for an agent not made to be talked to. */
  messageField?: string | null;
  published?: boolean;
  homeSpaceId?: string | null;
  /** The spaces the agent is active in. */
  spaceIds?: readonly string[];
}

/**
 * The spaces where « Discuter » opens the chat on an agent; none: its main button is « Lancer ».
 * As the chat's commands do, an agent without a published version is offered in its home alone, to
 * who may write it: its draft runs. What only holds a run back (a missing connection, no model, an
 * empty prompt) is not asked: the chat opens all the same.
 */
export function discussSpaces(
  { messageField, published, homeSpaceId, spaceIds }: AgentTalk,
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
  if (!chatReachable || !messageField) return [];
  return actingSpaces(spaces)
    .filter(
      (space) =>
        space.permissions.includes("agents:run") &&
        spaceIds?.includes(space.id) &&
        (published || (space.id === homeSpaceId && space.permissions.includes("agents:write"))) &&
        (hereSpaceId === null || space.id === hereSpaceId),
    )
    .map((space) => space.id);
}

export function agentTalk(detail: AgentDetail): AgentTalk {
  return {
    messageField: detail.message_field,
    published: detail.published,
    homeSpaceId: detail.home_space_id,
    spaceIds: detail.space_ids,
  };
}
