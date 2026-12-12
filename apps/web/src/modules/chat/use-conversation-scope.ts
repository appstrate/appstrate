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
 * another space, starts cold: unread (`spaceIds` undefined), it waits for its row. No conversation
 * open (a new one) shows.
 */
export function useConversationScope(
  conversationId: string | undefined,
  spaceIds: readonly string[] | null | undefined,
  space: StudioSpace | null,
): { outcome: ChatScopeOutcome; markStarted: (id: string) => void } {
  const open = conversationId && space ? { space, key: scopeKey(space, conversationId) } : null;
  const [seenKey, setSeenKey] = useState<string | null>(null);
  if (open && spaceIds && conversationInScope(spaceIds, open.space) && seenKey !== open.key) {
    setSeenKey(open.key);
  }
  const markStarted = useCallback(
    (id: string) => {
      if (space) setSeenKey(scopeKey(space, id));
    },
    [space],
  );
  return {
    outcome: open
      ? chatScopeOutcome({ spaceIds, space: open.space, seenInScope: seenKey === open.key })
      : "show",
    markStarted,
  };
}

const scopeKey = (space: StudioSpace, conversationId: string) => `${space}/${conversationId}`;
