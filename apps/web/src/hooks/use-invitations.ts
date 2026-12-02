// SPDX-License-Identifier: Apache-2.0

import { useCallback } from "react";
import { useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { useQueryClient } from "@tanstack/react-query";
import { $api, client, type paths } from "../api/client";
import { useAuth } from "./use-auth";
import { roleI18nKey } from "./use-permissions";
import { orgStore } from "../stores/org-store";
import { orgKeys } from "../lib/query-keys";

/** One item of `GET /api/me/invitations`. */
export type PendingInvitation =
  paths["/api/me/invitations"]["get"]["responses"]["200"]["content"]["application/json"]["data"][number];

/**
 * The pending invitations addressed to the signed-in account, for the screens of
 * an account with no organization. Asked only for a verified address (the
 * server lists none otherwise) and never cached: each arrival reads them again.
 */
export function usePendingInvitations(enabled: boolean) {
  const { user } = useAuth();
  return $api.useQuery(
    "get",
    "/api/me/invitations",
    {},
    {
      enabled: enabled && !!user?.emailVerified,
      staleTime: 0,
      gcTime: 0,
      select: (list) => list.data,
    },
  );
}

/** Join the organization of an invitation and open it; throws the refusal for the caller to show. */
export function useAcceptInvitation() {
  const { t } = useTranslation("settings");
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  return useCallback(
    async (token: string) => {
      const { data } = await client.POST("/invite/{token}/accept", {
        params: { path: { token } },
      });
      // Refetch orgs so the new org is in the cache BEFORE setId triggers useAutoSelect.
      await queryClient.invalidateQueries({ queryKey: orgKeys.all });
      if (data?.id) {
        orgStore.getState().setId(data.id);
      }
      // An existing member keeps their role, whatever the invitation offered.
      if (data && !data.created) {
        toast.info(t("invite.roleUnchanged", { role: t(roleI18nKey(data.role)) }));
      }
      // Replaces the screen that joined: going back must not offer the invitation again.
      navigate("/", { replace: true });
    },
    [navigate, queryClient, t],
  );
}
