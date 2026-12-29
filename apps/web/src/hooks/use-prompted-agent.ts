// SPDX-License-Identifier: Apache-2.0

import { useQuery } from "@tanstack/react-query";
import { chatCommandsQuery } from "@appstrate/module-chat/chat-commands";
import { useSessionDetail } from "@appstrate/module-chat/unread";
import {
  useChatActingSpaceIds,
  useChatCan,
  useShellChatTransport,
} from "../modules/chat/use-chat-runtime";
import { useRowSpaceGrants } from "./use-permissions";

/**
 * The agent a message of conversation `sessionId` names by its prompt name, which only the chat's
 * commands resolve, in the space that conversation is limited to if it is; `undefined` for a reader
 * who does not write there, or an agent they are not offered.
 */
export function usePromptedAgent(promptName: string, sessionId: string) {
  const transport = useShellChatTransport();
  const can = useChatCan();
  const host = { can, canIn: useRowSpaceGrants(), actingSpaceIds: useChatActingSpaceIds() };
  const { data: session } = useSessionDetail(can("chat:write") ? sessionId : null, transport);
  const { data } = useQuery(
    chatCommandsQuery(
      session ? transport : undefined,
      { originSpaceId: session?.spaceId ?? null, restricted: session?.restricted ?? false },
      host,
    ),
  );
  return data?.agents.find(({ name }) => name === promptName);
}
