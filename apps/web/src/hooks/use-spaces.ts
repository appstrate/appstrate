// SPDX-License-Identifier: Apache-2.0

import { useMemo } from "react";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { $api } from "../api/client";
import { invalidatePaths } from "../lib/query-keys";
import { useInvalidatePaths } from "./use-invalidate-paths";
import { queryClient } from "../lib/query-client";
import { isOwnPersonalSpace } from "../lib/own-personal-space";
import { spaceLabel } from "../lib/space-label";
import { packageOwner } from "../lib/package-owner";
import { learnOrgSlugs, scopeOfAddress } from "../lib/request-scope";
import { orgOnlyHeader, useOrgOnlyScope } from "./use-org-scope";
import { invalidateIntegrationQueries } from "./use-integrations";

/** The one request init for the listing: the boot prime must land on `useSpaces`'s key. */
function spacesListInit(header: ReturnType<typeof orgOnlyHeader>) {
  return { params: { header } };
}

/** `enabled: false` for a surface that mounts the hook but needs no space list. */
export function useSpaces(enabled = true) {
  const scope = useOrgOnlyScope();
  return $api.useQuery("get", "/api/spaces", spacesListInit(scope.header), {
    enabled: enabled && scope.enabled,
    select: (e) => e.data,
  });
}

/** The answered listings of `useSpacesByOrg`'s queries, in order: stable, so is their combination. */
function listingsOf(results: readonly { data?: SpaceListing }[]): (SpaceListing | undefined)[] {
  return results.map((result) => result.data);
}

/**
 * The space listing of each organization of `orgIds`, by organization id, each read with its own
 * `X-Org-Id` (under the key `useSpaces` reads there): for a page whose address names no
 * organization and whose rows belong to several. `undefined` for a listing not answered yet. The
 * map changes only when a listing or the ids do, whatever array the caller passes each render.
 */
export function useSpacesByOrg(
  orgIds: readonly string[],
): ReadonlyMap<string, SpaceListing | undefined> {
  const listings = useQueries({
    queries: orgIds.map((orgId) =>
      $api.queryOptions("get", "/api/spaces", spacesListInit(orgOnlyHeader(orgId)), {
        select: (e) => e.data,
      }),
    ),
    combine: listingsOf,
  });
  const ids = orgIds.join(" ");
  return useMemo(
    () => new Map((ids ? ids.split(" ") : []).map((orgId, i) => [orgId, listings[i]])),
    [ids, listings],
  );
}

/** One organization's space listing, as `useSpaces` selects it. */
export type SpaceListing = NonNullable<ReturnType<typeof useSpaces>["data"]>;

/**
 * The caller's personal space id (« Mon espace »): `null` until the listing answers, and when it
 * failed or answered without one (`failed`: a role preview lists none, whatever role is
 * previewed), so `null` without `failed` only ever means loading.
 */
export function useOwnPersonalSpaceId(): { spaceId: string | null; failed: boolean } {
  const { data: spaces, isError } = useSpaces();
  const spaceId = spaces?.find(isOwnPersonalSpace)?.id ?? null;
  return { spaceId, failed: isError || (spaces !== undefined && spaceId === null) };
}

/** The listed spaces among `spaceIds`, in order; the ones the listing does not know are left out. */
export function useSpacesOf(spaceIds: readonly string[]) {
  const { data: spaces } = useSpaces();
  return spaceIds.flatMap((id) => spaces?.find((s) => s.id === id) ?? []);
}

function useSpaceSayer(
  say: (space: NonNullable<ReturnType<typeof useSpaces>["data"]>[number], t: TFunction) => string,
): (id: string | null | undefined) => string | undefined {
  const { t } = useTranslation();
  const { data: spaces } = useSpaces();
  return (id) => {
    const space = spaces?.find((s) => s.id === id);
    return space && say(space, t);
  };
}

/** What to call a space of the listing, by id; `undefined` for one the caller does not reach. */
export const useSpaceLabelOf = () => useSpaceSayer(spaceLabel);

/** « Appartient à l'équipe Studio », by home space id; `undefined` for a home the listing lacks (§6.9). */
export const usePackageOwnerOf = () => useSpaceSayer(packageOwner);

/**
 * Start the listing at boot (`main.tsx`): every space-scoped request waits on it. Only once the
 * org list resolves the organization the address names (a removed caller would open the app on
 * a 403).
 * A failure is not cached; `useSpaces` refetches on mount.
 */
export function primeSpaceList(orgs: Promise<readonly { id: string; slug: string }[]>): void {
  orgs.then(
    (list) => {
      // Learnt before the request, not when the org query adopts the list: the scoping middleware
      // resolves the address's organization, and with it the role preview's `X-View-As`, from it.
      learnOrgSlugs(list);
      const { orgId } = scopeOfAddress(window.location.pathname);
      if (!orgId) return;
      void queryClient.prefetchQuery(
        $api.queryOptions("get", "/api/spaces", spacesListInit(orgOnlyHeader(orgId))),
      );
    },
    () => {},
  );
}

/** The listing of an org the caller belongs to, current or not: same key as `useSpaces` for the current one. */
export function useOrgSpaces(orgId: string | null) {
  return $api.useQuery("get", "/api/spaces", spacesListInit(orgOnlyHeader(orgId)), {
    enabled: !!orgId,
    select: (e) => e.data,
  });
}

export function useSpace(spaceId: string) {
  const scope = useOrgOnlyScope();
  return $api.useQuery(
    "get",
    "/api/spaces/{id}",
    { params: { path: { id: spaceId }, header: scope.header } },
    { enabled: scope.enabled && !!spaceId },
  );
}

/** List and detail are different path strings; visibility and the default role determine implicit member rows, which each org member also carries (`/api/orgs/{orgId}`). */
const useInvalidateSpaces = () =>
  useInvalidatePaths(
    "/api/spaces",
    "/api/spaces/{id}",
    "/api/spaces/{id}/roles",
    "/api/spaces/{id}/members",
    "/api/orgs/{orgId}",
  );

export function useCreateSpace() {
  const invalidate = useInvalidateSpaces();
  return $api.useMutation("post", "/api/spaces", {
    meta: { errorHandledByCaller: true },
    onSuccess: invalidate,
  });
}

export function useUpdateSpace() {
  const invalidate = useInvalidateSpaces();
  const qc = useQueryClient();
  return $api.useMutation("patch", "/api/spaces/{id}", {
    meta: { errorHandledByCaller: true },
    onSuccess: () => {
      invalidate();
      // Closing the space unshares the connections of owners it leaves without access.
      void invalidateIntegrationQueries(qc);
    },
  });
}

export function useDeleteSpace() {
  const qc = useQueryClient();
  return $api.useMutation("delete", "/api/spaces/{id}", {
    meta: { errorHandledByCaller: true },
    onSuccess: () => {
      // Each org member lists the spaces they reach.
      void invalidatePaths(qc, ["/api/spaces", "/api/orgs/{orgId}"]);
      // The page still showing the deleted space would re-read it, a 404: stale only.
      void invalidatePaths(
        qc,
        ["/api/spaces/{id}", "/api/spaces/{id}/roles", "/api/spaces/{id}/members"],
        "none",
      );
    },
  });
}

/** The transfer: an orphaned personal space becomes the team space its body names. */
export function useConvertSpaceToTeam() {
  const invalidate = useInvalidateSpaces();
  return $api.useMutation("post", "/api/spaces/{id}/convert-to-team", {
    // Its one caller, the convert dialog, shows the refusal under the name it refuses.
    meta: { errorHandledByCaller: true },
    onSuccess: invalidate,
  });
}

/** Run the offboarding routine on one orphaned personal space immediately. */
export function useSweepPersonalSpace() {
  const invalidate = useInvalidateSpaces();
  return $api.useMutation("post", "/api/spaces/{id}/sweep-now", { onSuccess: invalidate });
}
