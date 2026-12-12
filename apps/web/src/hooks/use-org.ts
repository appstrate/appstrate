// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect } from "react";
import { useNavigate } from "react-router-dom";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { VIEW_AS_HEADER } from "@appstrate/core/permissions";
import { $api, client } from "../api/client";
import {
  exitViewAs,
  serializeViewAs,
  viewAsStore,
  type ViewAsPersona,
} from "../stores/view-as-store";
import { learnOrgSlugs } from "../lib/request-scope";
import { orgHomePath } from "../lib/addresses";
import { rememberOrg } from "../stores/scope-memory-store";
import { useCurrentOrgId } from "./use-scope";
import {
  invalidateOrgDetail,
  invalidatePackageCaches,
  invalidatePaths,
  orgKeys,
  removeOrgScopedQueries,
} from "../lib/query-keys";
import { invalidateIntegrationQueries } from "./use-integrations";
import { memberPersonalSpaceRoleRequest } from "../lib/personal-space-role";
import { viewAsRefusalCode } from "../lib/view-as-refusal";

// Reactive hook for query key usage — re-renders when org changes
export { useCurrentOrgId } from "./use-scope";

/** The current org's detail (members, invitations, storage): one cache entry for every reader. */
export function useOrgDetail(options?: { enabled?: boolean }) {
  const orgId = useCurrentOrgId();
  return $api.useQuery(
    "get",
    "/api/orgs/{orgId}",
    { params: { path: { orgId: orgId ?? "" } } },
    { enabled: (options?.enabled ?? true) && !!orgId },
  );
}

/** Invitations: the write refreshes the org detail that lists them. */
export function useInviteMember() {
  const qc = useQueryClient();
  return $api.useMutation("post", "/api/orgs/{orgId}/members", {
    meta: { errorHandledByCaller: true },
    onSuccess: () => void invalidateOrgDetail(qc),
  });
}

export function useUpdateInvitation() {
  const qc = useQueryClient();
  return $api.useMutation("patch", "/api/orgs/{orgId}/invitations/{invitationId}", {
    meta: { errorHandledByCaller: true },
    onSuccess: () => void invalidateOrgDetail(qc),
  });
}

export function useCancelInvitation() {
  const qc = useQueryClient();
  return $api.useMutation("delete", "/api/orgs/{orgId}/invitations/{invitationId}", {
    onSuccess: () => void invalidateOrgDetail(qc),
  });
}

/**
 * What an org-role change or a removal touches beyond the org: a promotion deletes the
 * explicit space roles, a removal the space seats, and a drop that ends space access
 * unshares the member's connections.
 */
export function invalidateMemberWrite(queryClient: QueryClient): void {
  void invalidateOrgDetail(queryClient);
  void invalidatePaths(queryClient, ["/api/spaces/{id}/members"]);
  void invalidateIntegrationQueries(queryClient);
}

/** A personal-space role changes the permissions each space serves and the verdicts package rows carry. */
export function invalidatePersonalSpaceRoleWrite(queryClient: QueryClient): void {
  void invalidatePaths(queryClient, ["/api/spaces", "/api/spaces/{id}"]);
  invalidatePackageCaches(queryClient);
}

export function useRemoveMember() {
  const qc = useQueryClient();
  return $api.useMutation("delete", "/api/orgs/{orgId}/members/{userId}", {
    onSuccess: () => invalidateMemberWrite(qc),
  });
}

/** What removing a member would stop in team spaces; never cached, so each opening of the confirmation starts from a fresh load. */
export function useMemberDepartureImpact(orgId: string | undefined, userId: string | null) {
  return $api.useQuery(
    "get",
    "/api/orgs/{orgId}/members/{userId}/departure-impact",
    { params: { path: { orgId: orgId ?? "", userId: userId ?? "" } } },
    { enabled: !!orgId && !!userId, staleTime: 0, gcTime: 0, select: (envelope) => envelope.data },
  );
}

/** A member's own role in their personal space: PUT sets it, DELETE returns them to the org default. */
export function useSetMemberPersonalSpaceRole() {
  const qc = useQueryClient();
  const onSuccess = () => {
    void invalidateOrgDetail(qc);
    invalidatePersonalSpaceRoleWrite(qc);
  };
  const path = "/api/orgs/{orgId}/members/{userId}/personal-space-role" as const;
  const put = $api.useMutation("put", path, { onSuccess });
  const clear = $api.useMutation("delete", path, { onSuccess });
  return {
    isPending: put.isPending || clear.isPending,
    apply: (orgId: string, userId: string, selectValue: string) => {
      const params = { path: { orgId, userId } };
      const request = memberPersonalSpaceRoleRequest(selectValue);
      if (request.method === "DELETE") clear.mutate({ params });
      else put.mutate({ params, body: request.body });
    },
  };
}

export function useChangeMemberRole() {
  const qc = useQueryClient();
  return $api.useMutation("put", "/api/orgs/{orgId}/members/{userId}", {
    onSuccess: () => invalidateMemberWrite(qc),
  });
}

/**
 * The listing, its persona's organization answered as the persona. It names that organization
 * itself: the address's slug resolves only once this very listing is learnt, so at boot the
 * scoping middleware could name neither the organization nor the persona.
 */
async function requestOrgs(persona: ViewAsPersona | null) {
  const { data } = await client.GET(
    "/api/orgs",
    persona
      ? {
          params: { header: { [VIEW_AS_HEADER]: serializeViewAs(persona) } },
          headers: { "X-Org-Id": persona.orgId },
        }
      : {},
  );
  return data?.data ?? [];
}

/**
 * A refused role preview is ended by the response middleware while its read fails: asked again
 * without the persona, it answers. Done in the read, not as a query retry (which pauses for good
 * in an unfocused tab, leaving the org gate an empty list). Exported for its test.
 */
export async function readPastRefusedPreview<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (viewAsRefusalCode(error) === null) throw error;
    return read();
  }
}

/** The caller's org list, boot prime and mounted query alike. */
function fetchOrgs() {
  // Read at each try: a refused preview is ended by the first one.
  return readPastRefusedPreview(() => requestOrgs(viewAsStore.getState().persona));
}

type OrgList = Awaited<ReturnType<typeof requestOrgs>>;

/**
 * The org listing as answered FOR `persona` (the `permissions` every `can()` reads). The store
 * does not hold the persona yet on purpose: `enterViewAs` commits both together, so nothing
 * renders the previewer's authority under the persona's banner.
 */
export function fetchOrgsAs(persona: ViewAsPersona) {
  return requestOrgs(persona);
}

/** In-flight list from `primeOrgList()`, adopted once by the first `useOrg()` to mount. */
let primedOrgs: ReturnType<typeof fetchOrgs> | null = null;

/**
 * Start the org list at boot (see `main.tsx`) without waiting for the org gate: `GET /api/orgs`
 * needs only the session cookie. The query adopts the promise as its own result. A failure is
 * dropped, not cached: a poisoned `["orgs"]` entry would read as an empty list and bounce a
 * legitimate user into onboarding after login.
 */
export function primeOrgList(): Promise<OrgList> {
  const request = fetchOrgs();
  primedOrgs = request;
  request.catch(() => {
    if (primedOrgs === request) primedOrgs = null;
  });
  return request;
}

/** The slugs the address resolves are learned with the list (`lib/request-scope.ts`). */
async function orgListQueryFn() {
  const primed = primedOrgs;
  primedOrgs = null;
  const orgs = await (primed ?? fetchOrgs());
  learnOrgSlugs(orgs);
  return orgs;
}

export function useOrg() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const currentOrgId = useCurrentOrgId();

  const { data: orgs = [], isLoading } = useQuery({
    queryKey: orgKeys.all,
    queryFn: orgListQueryFn,
  });

  // A list seeded without the query function (a test, `setQueryData`) still resolves its slugs.
  useEffect(() => {
    if (orgs.length > 0) learnOrgSlugs(orgs);
  }, [orgs]);

  useEffect(() => {
    if (currentOrgId) rememberOrg(currentOrgId);
  }, [currentOrgId]);

  /**
   * Leaves for another organization's home: the address is the selection, and the cache follows
   * it there (`OrgScopeGate`). A preview belongs to the organization left: it ends.
   */
  const switchOrg = useCallback(
    (orgId: string) => {
      if (orgId === currentOrgId) return;
      const target = orgs.find((o) => o.id === orgId);
      if (!target) return;
      exitViewAs();
      navigate(orgHomePath(target.slug));
    },
    [currentOrgId, orgs, navigate],
  );

  /** Steps out of an org the caller left or deleted; dropped from the cache first so `/` cannot re-pick it. */
  const forgetOrg = useCallback(
    (orgId: string) => {
      const remaining = (queryClient.getQueryData<OrgList>(orgKeys.all) ?? []).filter(
        (o) => o.id !== orgId,
      );
      queryClient.setQueryData<OrgList>(orgKeys.all, remaining);
      learnOrgSlugs(remaining);
      exitViewAs();
      rememberOrg(remaining[0]?.id ?? null);
      removeOrgScopedQueries(queryClient);
      navigate("/", { replace: true });
      void queryClient.invalidateQueries({ queryKey: orgKeys.all });
    },
    [queryClient, navigate],
  );

  const currentOrg = orgs.find((o) => o.id === currentOrgId) ?? null;

  return {
    currentOrg,
    orgs,
    switchOrg,
    forgetOrg,
    loading: isLoading,
  };
}
