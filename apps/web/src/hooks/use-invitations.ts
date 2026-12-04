// SPDX-License-Identifier: Apache-2.0

import { useCallback } from "react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { $api, client, type paths } from "../api/client";
import i18n from "../i18n";
import { useAuth } from "./use-auth";
import { roleI18nKey } from "./use-permissions";
import { orgStore } from "../stores/org-store";
import { PENDING_INVITATIONS_PATH, invalidatePaths, orgKeys } from "../lib/query-keys";

/** One item of `GET /api/me/invitations`. */
export type PendingInvitation =
  paths[typeof PENDING_INVITATIONS_PATH]["get"]["responses"]["200"]["content"]["application/json"]["data"][number];

/**
 * The pending invitations addressed to the signed-in account. Asked only for a
 * verified address (the server lists none otherwise), never cached, and read
 * again when the window comes back: an invitation is sent from somewhere else.
 */
export function usePendingInvitations(enabled = true) {
  const { user } = useAuth();
  return $api.useQuery(
    "get",
    PENDING_INVITATIONS_PATH,
    {},
    {
      enabled: enabled && !!user?.emailVerified,
      staleTime: 0,
      gcTime: 0,
      refetchOnWindowFocus: true,
      select: (list) => list.data,
    },
  );
}

/** How many invitations wait for the signed-in account: what a closed control signals. */
export function usePendingInvitationCount(): number {
  return usePendingInvitations().data?.length ?? 0;
}

/** The organization joined by `POST /api/me/invitations/{id}/accept`. */
type JoinedOrganization =
  paths["/api/me/invitations/{id}/accept"]["post"]["responses"]["200"]["content"]["application/json"];

/**
 * After an accept: the joined organization is in the org list when this resolves with its id
 * (`useAutoSelect` picks from that list).
 */
async function afterJoin(queryClient: QueryClient, data: JoinedOrganization | undefined) {
  await queryClient.invalidateQueries({ queryKey: orgKeys.all });
  // An existing member keeps their role, whatever the invitation offered.
  if (data && !data.created) {
    toast.info(
      i18n.t("invite.roleUnchanged", {
        ns: "settings",
        role: i18n.t(roleI18nKey(data.role), { ns: "settings" }),
      }),
    );
  }
  return data?.id;
}

/** Join through the e-mailed link's token. Throws the refusal. */
async function joinOrganizationByToken(queryClient: QueryClient, token: string) {
  const { data } = await client.POST("/invite/{token}/accept", { params: { path: { token } } });
  return afterJoin(queryClient, data);
}

/** Join through a listed invitation, by its id. Throws the refusal. */
async function joinOrganizationById(queryClient: QueryClient, id: string) {
  const { data } = await client.POST("/api/me/invitations/{id}/accept", {
    params: { path: { id } },
  });
  return afterJoin(queryClient, data);
}

/**
 * A join asked from a list of invitations. A refusal is toasted like any failed
 * mutation and usually means the invitation is gone, or was accepted from
 * another window: the organizations are read again then, and the invitations
 * after every outcome, the join staying in flight until they are.
 */
export function invitationJoinMutation(
  queryClient: QueryClient,
  onJoined: (orgId: string) => void,
) {
  return {
    mutationFn: (id: string) => joinOrganizationById(queryClient, id),
    onSuccess: (orgId: string | undefined) => {
      if (orgId) onJoined(orgId);
    },
    onError: () => queryClient.invalidateQueries({ queryKey: orgKeys.all }),
    onSettled: () => invalidatePaths(queryClient, [PENDING_INVITATIONS_PATH]),
  };
}

/**
 * A decline asked from a list of invitations (by id): the invitation leaves the list for good, and its
 * inviter sees it declined. A refusal is toasted like any failed mutation (the invitation was
 * accepted, cancelled or declined elsewhere); the invitations are read again after every
 * outcome, the decline staying in flight until they are.
 */
export function invitationDeclineMutation(queryClient: QueryClient) {
  return {
    mutationFn: async (id: string) => {
      await client.POST("/api/me/invitations/{id}/decline", {
        params: { path: { id } },
      });
    },
    onSettled: () => invalidatePaths(queryClient, [PENDING_INVITATIONS_PATH]),
  };
}

/**
 * The answers to a list of invitations, one at a time: `joining` or `declining` is the invitation id in
 * flight, and `busy` holds every other answer back meanwhile.
 */
export function useInvitationAnswers(onJoined: (orgId: string) => void) {
  const queryClient = useQueryClient();
  const joinAnswer = useMutation(invitationJoinMutation(queryClient, onJoined));
  const declineAnswer = useMutation(invitationDeclineMutation(queryClient));
  return {
    joining: joinAnswer.isPending ? joinAnswer.variables : null,
    declining: declineAnswer.isPending ? declineAnswer.variables : null,
    busy: joinAnswer.isPending || declineAnswer.isPending,
    join: joinAnswer.mutate,
    decline: declineAnswer.mutate,
  };
}

/** Open a joined organization from a screen outside the app's shell. */
export function useOpenJoinedOrganization() {
  const navigate = useNavigate();
  return useCallback(
    (orgId: string) => {
      orgStore.getState().setId(orgId);
      // Replaces the screen that joined: going back must not offer the invitation again.
      navigate("/", { replace: true });
    },
    [navigate],
  );
}

/** Join the organization of an invitation and open it; throws the refusal for the caller to show. */
export function useAcceptInvitation() {
  const queryClient = useQueryClient();
  const open = useOpenJoinedOrganization();
  return useCallback(
    async (token: string) => {
      const orgId = await joinOrganizationByToken(queryClient, token);
      if (orgId) open(orgId);
    },
    [queryClient, open],
  );
}
