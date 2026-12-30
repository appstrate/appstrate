// SPDX-License-Identifier: Apache-2.0

import { useCallback, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import type { NewMessage } from "@appstrate/module-chat/ui";
import type { AgentConversationRow } from "@appstrate/module-chat/unread";
import { mintSessionId } from "@appstrate/shared-types/chat/session-id";
import type { FirstMessage } from "./agent-conversation";
import type { OpenAgentConversation } from "./use-agent-conversations";

/**
 * One with an agent, by what its first message came to: `stored`, it is the conversation; `failed`,
 * it was refused or its answer lost, and the chat's list alone says whether it is; `null` before it
 * is sent and while it is on its way.
 */
type Started =
  | { first: "stored"; conversation: AgentConversationRow }
  | { first: "failed" | null; conversation: OpenAgentConversation };

type StartedByKey = Readonly<Record<string, Started>>;

interface NewConversation {
  /** The history entry it is on. */
  entry: string;
  /** The id it takes with the assistant. */
  assistantId: string;
  /** Those it is with an agent, by the start their address names: gone back to, one is the same. */
  started: StartedByKey;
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

/** One stored while its reader was elsewhere is no new conversation: its start is for another. */
const withoutStored = (started: StartedByKey): StartedByKey =>
  Object.fromEntries(Object.entries(started).filter(([, { first }]) => first !== "stored"));

function reached(
  held: NewConversation,
  entry: string,
  address: string,
  startsWithOther: boolean,
): NewConversation {
  const chosen = held.next?.address === address ? held.next.message : null;
  if (!chosen && !startsWithOther) return opened(entry);
  return { ...held, entry, started: withoutStored(held.started), carried: chosen, next: null };
}

/**
 * The new conversation on screen, whoever it is for: one id per recipient, and what is written
 * passed from one's box to the next's. Leaving it for a stored conversation or for « Nouvelle
 * conversation » ends it. `startKey`: the agent or the run its address names.
 */
export function useNewConversation(startKey: string | null) {
  const location = useLocation();
  const navigate = useNavigate();
  const address = location.pathname + location.search;
  const [held, setHeld] = useState(() => opened(location.key));
  if (held.entry !== location.key) {
    setHeld(reached(held, location.key, address, startKey !== null));
  }
  const start = useCallback(
    (conversation: OpenAgentConversation) => {
      if (!startKey) return;
      setHeld((now) => ({
        ...now,
        started: { ...now.started, [startKey]: { first: null, conversation } },
      }));
    },
    [startKey],
  );
  /** Followed by its id: its address may be another one's by now, or have changed under it. */
  const became = (id: string, change: (one: Started) => Started) =>
    setHeld((now) => ({
      ...now,
      started: Object.fromEntries(
        Object.entries(now.started).map(([key, one]) => [
          key,
          one.conversation.id === id ? change(one) : one,
        ]),
      ),
    }));
  return {
    assistantId: held.assistantId,
    started: held.started,
    start,
    /** What tells it of the first message of the conversation `id`. */
    firstMessageOf: (id: string): FirstMessage => ({
      onSending: () => became(id, ({ conversation }) => ({ first: null, conversation })),
      onStored: ({ id: runId, runNumber }) =>
        became(id, ({ conversation }) => ({
          first: "stored",
          conversation: { ...conversation, runId, runNumber },
        })),
      onFailed: () => became(id, ({ conversation }) => ({ first: "failed", conversation })),
    }),
    carried: held.carried,
    /** Addresses it to the recipient at `to`, with what is written so far. */
    writeTo: (to: string, message: NewMessage) => {
      setHeld((now) => ({ ...now, next: { address: to, message } }));
      navigate(to, { replace: true });
    },
  };
}
