// SPDX-License-Identifier: Apache-2.0

import { $api } from "../api/client";
import { grantedInSomeActingSpace } from "../lib/space-lists";
import { useCurrentOrgId } from "./use-scope";
import { useSpaces } from "./use-spaces";

/**
 * The agent a chat message names by its prompt name, which only the chat's commands resolve;
 * `undefined` for a reader who does not write in the chat, or an agent they are not offered.
 */
export function usePromptedAgent(promptName: string) {
  const orgId = useCurrentOrgId();
  const { data: spaces } = useSpaces();
  const { data } = $api.useQuery(
    "get",
    "/api/orgs/{orgId}/chat/commands",
    { params: { path: { orgId: orgId ?? "" } } },
    {
      enabled: orgId !== null && grantedInSomeActingSpace(spaces, "chat:write"),
      staleTime: 5 * 60_000,
    },
  );
  return data?.agents.find(({ name }) => name === promptName);
}
