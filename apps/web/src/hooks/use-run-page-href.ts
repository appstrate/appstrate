// SPDX-License-Identifier: Apache-2.0

import { useCallback } from "react";
import type { EnrichedRun } from "@appstrate/shared-types";
import { runConversationRest, runRest } from "../lib/addresses";
import {
  conversationKey,
  isConversationLine,
  type ConversationLine,
} from "../lib/run-conversation";
import { useReachableSpaceLink } from "./use-can-reach";
import { useChatPath, useStudioPath } from "./use-scope";

type RunPageTarget = Pick<EnrichedRun, "id" | "packageId" | "spaceId">;
type MessageTarget = Pick<EnrichedRun, "id" | "conversation_id" | "message_session_id" | "spaceId">;

/**
 * A run's page, entering its space when it is not the working one: none when the run has no
 * agent left to live under or its page does not open for the reader.
 */
export function useRunPageLink(): (run: RunPageTarget) => string | undefined {
  const linkInSpace = useReachableSpaceLink();
  const studio = useStudioPath();
  return useCallback(
    ({ id, packageId, spaceId }) =>
      (packageId && linkInSpace(studio(runRest(packageId, id)), spaceId)) || undefined,
    [linkInSpace, studio],
  );
}

export function useRunPageHref(run: RunPageTarget): string | undefined {
  return useRunPageLink()(run);
}

/**
 * Where the conversation `run` is a message of opens: the chat for a chat message, else its page, on
 * that message. It needs no agent.
 */
export function useConversationPageLink(): (run: MessageTarget) => string | undefined {
  const linkInSpace = useReachableSpaceLink();
  const studio = useStudioPath();
  const chat = useChatPath();
  return useCallback(
    (run) =>
      run.message_session_id
        ? chat(run.message_session_id, "all")
        : linkInSpace(studio(runConversationRest(conversationKey(run), run.id)), run.spaceId),
    [linkInSpace, studio, chat],
  );
}

/**
 * Where the line of a listed run leads: its conversation, else its own page. A sub-run's row under
 * its parent carries no `conversation` and leads to its own.
 */
export function useRunLineLink(): (
  run: RunPageTarget & MessageTarget & ConversationLine,
) => string | undefined {
  const runPage = useRunPageLink();
  const conversationPage = useConversationPageLink();
  return useCallback(
    (run) => (isConversationLine(run) ? conversationPage(run) : runPage(run)),
    [runPage, conversationPage],
  );
}
