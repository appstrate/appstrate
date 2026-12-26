// SPDX-License-Identifier: Apache-2.0

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import { SESSIONS_QUERY_KEY } from "@appstrate/module-chat/unread";
import { client } from "../api/client";
import { useChatPath, useCurrentOrgId } from "./use-scope";

/** Opens the conversation that continues the run: the one opened before, while nothing is sent there. */
export function useReplyToRun() {
  const orgId = useCurrentOrgId();
  const chat = useChatPath();
  const navigate = useNavigate();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (runId: string) => {
      const { data } = await client.POST("/api/orgs/{orgId}/chat/sessions", {
        params: { path: { orgId: orgId ?? "" } },
        body: { reply_to_run_id: runId },
      });
      return data!;
    },
    onSuccess: ({ id }) => {
      void qc.invalidateQueries({ queryKey: SESSIONS_QUERY_KEY });
      navigate(chat(id, "all"));
    },
  });
}
