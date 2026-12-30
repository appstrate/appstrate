// SPDX-License-Identifier: Apache-2.0

import { useCallback, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import type { NewMessage } from "@appstrate/module-chat/ui";
import { mintSessionId } from "@appstrate/shared-types/chat/session-id";
import type { OpenAgentConversation } from "./use-agent-conversations";

interface NewConversation {
  /** The history entry it is on. */
  entry: string;
  /** The id it takes with the assistant. */
  assistantId: string;
  /** Those it is with an agent, by the start their address names: gone back to, one is the same. */
  started: Readonly<Record<string, OpenAgentConversation>>;
  /** What was written for the recipient before this one; `null` when none was changed. */
  carried: NewMessage | null;
  /** The recipient chosen, until its address is reached. */
  next: { address: string; message: NewMessage } | null;
}

const opened = (entry: string): NewConversation => ({
  entry,
  assistantId: mintSessionId(),
  started: {},
  carried: null,
  next: null,
});

function reached(
  held: NewConversation,
  entry: string,
  address: string,
  startsWithOther: boolean,
): NewConversation {
  if (held.next?.address === address) {
    return { ...held, entry, carried: held.next.message, next: null };
  }
  return startsWithOther ? { ...held, entry, carried: null, next: null } : opened(entry);
}

/**
 * The new conversation on screen, whoever it is for: one id per recipient, and what is written
 * passed from one's box to the next's. Leaving it for a stored conversation or for « Nouvelle
 * conversation » ends it. `startsWithOther`: its address names an agent or a run.
 */
export function useNewConversation(startsWithOther: boolean) {
  const location = useLocation();
  const navigate = useNavigate();
  const address = location.pathname + location.search;
  const [held, setHeld] = useState(() => opened(location.key));
  if (held.entry !== location.key) {
    setHeld(reached(held, location.key, address, startsWithOther));
  }
  const setStarted = useCallback(
    (change: (started: NewConversation["started"]) => NewConversation["started"]) =>
      setHeld((now) => ({ ...now, started: change(now.started) })),
    [],
  );
  return {
    assistantId: held.assistantId,
    started: held.started,
    setStarted,
    carried: held.carried,
    /** Addresses it to the recipient at `to`, with what is written so far. */
    writeTo: (to: string, message: NewMessage) => {
      setHeld((now) => ({ ...now, next: { address: to, message } }));
      navigate(to, { replace: true });
    },
  };
}
