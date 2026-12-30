// SPDX-License-Identifier: Apache-2.0

import { useMemo } from "react";
import { chatActsIn } from "@appstrate/core/chat-contract";
import { listedAgents, useAgents } from "../../hooks/use-packages";
import { useSpaces } from "../../hooks/use-spaces";
import { isQueryInFlight } from "../../lib/query-state";
import { spacesWhere } from "../../lib/space-lists";
import { useChatFilter } from "./use-chat-runtime";

/** An agent as the line « À : » draws it. */
export interface RecipientAgent {
  packageId: string;
  name: string;
  icon: string | null;
  color: string | null;
}

export interface OfferedAgent extends RecipientAgent {
  /** Where its reader may write to it, in the scope of the address. */
  spaceIds: string[];
}

/** The agents a new conversation of the chat may be for, by name, in the scope of the address. */
export function useRecipients({ enabled = true } = {}): {
  agents: OfferedAgent[];
  pending: boolean;
} {
  const { spaceId } = useChatFilter();
  const { data: spaces } = useSpaces();
  const writes = spacesWhere(
    spaces,
    (can, space) =>
      (spaceId === null || space.id === spaceId) &&
      chatActsIn(space.permissions) &&
      can("agents:run"),
  );
  const query = useAgents({
    spanning: spaceId === null,
    enabled: enabled && writes.length > 0,
  });
  const agents = useMemo(
    () =>
      listedAgents(query.data ?? [])
        .map((agent) => ({
          packageId: agent.id,
          name: agent.display_name || agent.id,
          icon: agent.icon ?? null,
          color: agent.color ?? null,
          spaceIds: (agent.message_space_ids ?? []).filter(
            (id) => spaceId === null || id === spaceId,
          ),
        }))
        .filter(({ spaceIds }) => spaceIds.length > 0)
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" })),
    [query.data, spaceId],
  );
  return { agents, pending: isQueryInFlight(query) };
}
