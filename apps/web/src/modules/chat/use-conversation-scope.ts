// SPDX-License-Identifier: Apache-2.0

import { useCallback, useState } from "react";
import type { StudioSpace } from "../../lib/addresses";
import {
  chatScopeOutcome,
  conversationInScope,
  type ChatScopeOutcome,
} from "../../lib/scope-switch";

/**
 * The open conversation against the address's scope (`chatScopeOutcome`). The page remembers ONE
 * conversation of ONE scope as seen in it: its row read in scope, or `markStarted` (the page
 * started or picked it here, before its row is read). Another conversation, or this one under
 * another space, starts cold. An unread row (`spaceIds` undefined) shows and marks nothing.
 */
export function useConversationScope(
  conversationId: string | undefined,
  spaceIds: readonly string[] | undefined,
  space: StudioSpace | null,
): { outcome: ChatScopeOutcome; markStarted: (id: string) => void } {
  const key = conversationId && space ? scopeKey(space, conversationId) : null;
  const [seenKey, setSeenKey] = useState<string | null>(null);
  const inScope = spaceIds === undefined || space === null || conversationInScope(spaceIds, space);
  if (key !== null && spaceIds !== undefined && inScope && seenKey !== key) setSeenKey(key);
  const markStarted = useCallback(
    (id: string) => {
      if (space) setSeenKey(scopeKey(space, id));
    },
    [space],
  );
  return {
    outcome: chatScopeOutcome({ inScope, seenInScope: key !== null && seenKey === key }),
    markStarted,
  };
}

const scopeKey = (space: StudioSpace, conversationId: string) => `${space}/${conversationId}`;
