// SPDX-License-Identifier: Apache-2.0

import { useCallback, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { useQueryClient } from "@tanstack/react-query";
import { $api, client, type paths } from "../api/client";
import { useAuth } from "./use-auth";
import { roleI18nKey } from "./use-permissions";
import { orgStore } from "../stores/org-store";
import { toastError } from "../lib/mutation-error";
import { invalidatePaths, orgKeys } from "../lib/query-keys";

/** One item of `GET /api/me/invitations`. */
export type PendingInvitation =
  paths["/api/me/invitations"]["get"]["responses"]["200"]["content"]["application/json"]["data"][number];

/**
 * The pending invitations addressed to the signed-in account. Asked only for a
 * verified address (the server lists none otherwise) and never cached: each
 * screen that mounts reads them again.
 */
export function usePendingInvitations(enabled = true) {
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

/** How many invitations wait for the signed-in account: what a closed control signals. */
export function usePendingInvitationCount(): number {
  return usePendingInvitations().data?.length ?? 0;
}

/**
 * Join the organization of an invitation: it is in the org list when this
 * resolves with its id. Throws the refusal for the caller to show.
 */
export function useJoinOrganization() {
  const { t } = useTranslation("settings");
  const queryClient = useQueryClient();

  return useCallback(
    async (token: string) => {
      const { data } = await client.POST("/invite/{token}/accept", {
        params: { path: { token } },
      });
      // The org list holds the organization before anything selects it (`useAutoSelect`).
      await queryClient.invalidateQueries({ queryKey: orgKeys.all });
      // An existing member keeps their role, whatever the invitation offered.
      if (data && !data.created) {
        toast.info(t("invite.roleUnchanged", { role: t(roleI18nKey(data.role)) }));
      }
      return data?.id;
    },
    [queryClient, t],
  );
}

/** Join the organization of an invitation and open it, from a screen outside the app's shell. */
export function useAcceptInvitation() {
  const navigate = useNavigate();
  const joinOrganization = useJoinOrganization();

  return useCallback(
    async (token: string) => {
      const orgId = await joinOrganization(token);
      if (orgId) orgStore.getState().setId(orgId);
      // Replaces the screen that joined: going back must not offer the invitation again.
      navigate("/", { replace: true });
    },
    [joinOrganization, navigate],
  );
}

/**
 * One join at a time over a list of invitations. `joining` is the token in
 * flight: busy until that invitation leaves the list (read again) or the screen
 * itself leaves. A refusal is toasted and the list read again: the invitation is
 * usually gone (expired, cancelled).
 */
export function useInvitationJoin(
  invitations: PendingInvitation[],
  accept: (token: string) => Promise<void>,
) {
  const queryClient = useQueryClient();
  const [started, setStarted] = useState<string | null>(null);
  const joining = invitations.some(({ token }) => token === started) ? started : null;

  const join = async (token: string) => {
    setStarted(token);
    try {
      await accept(token);
    } catch (err) {
      toastError(err);
      void invalidatePaths(queryClient, ["/api/me/invitations"]);
      setStarted(null);
    }
  };
  return { joining, join };
}
