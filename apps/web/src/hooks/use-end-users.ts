// SPDX-License-Identifier: Apache-2.0

import { keepPreviousData, useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { $api, client, type components } from "../api/client";
import { keysetPaging, pagedQueryKey } from "@appstrate/ui/keyset-paging";
import { invalidatePaths } from "../lib/query-keys";
import { useOrgScope } from "./use-org-scope";
import { usePermissions } from "./use-permissions";
import { useCurrentSpaceId } from "./use-scope";
import { mutationInSpace } from "../lib/scoping-headers";

/** Wire shape from the OpenAPI spec (components.schemas.EndUserObject). */
export type EndUserInfo = components["schemas"]["EndUserObject"];

interface EndUserListParams {
  limit?: number;
  search?: string;
}

/** `end-users:read`, which the schedule form's actor picker does not imply. */
function useEndUsersReadScope() {
  const scope = useOrgScope();
  const { can } = usePermissions();
  return { header: scope.header, enabled: scope.enabled && can("end-users:read") };
}

export function useEndUsers(params?: EndUserListParams) {
  const scope = useEndUsersReadScope();
  return $api.useQuery(
    "get",
    "/api/end-users",
    {
      params: {
        query: {
          limit: params?.limit,
          q: params?.search,
        },
        header: scope.header,
      },
    },
    { enabled: scope.enabled },
  );
}

/** The end-users, keyset-paged and searched server-side. The `[method, path]` prefix lets write invalidations reach it; the extra segment keeps it apart from `useEndUsers`. */
export function useEndUsersPaged({ search }: { search?: string } = {}) {
  const scope = useEndUsersReadScope();
  const query = { limit: 25, q: search?.trim() || undefined };
  return useInfiniteQuery({
    queryKey: pagedQueryKey("/api/end-users", { params: { header: scope.header, query } }),
    queryFn: async ({ pageParam, signal }) => {
      const { data } = await client.GET("/api/end-users", {
        params: { query: { ...query, startingAfter: pageParam }, header: scope.header },
        signal,
      });
      if (!data) throw new Error("empty response");
      return data;
    },
    ...keysetPaging,
    placeholderData: keepPreviousData,
    enabled: scope.enabled,
  });
}

export function useEndUser(endUserId: string) {
  const scope = useEndUsersReadScope();
  return $api.useQuery(
    "get",
    "/api/end-users/{id}",
    { params: { path: { id: endUserId }, header: scope.header } },
    { enabled: scope.enabled && !!endUserId },
  );
}

/** List and detail are different path strings: invalidate both after a write. */
function useInvalidateEndUsers() {
  const qc = useQueryClient();
  return () => invalidatePaths(qc, ["/api/end-users", "/api/end-users/{id}"]);
}

export function useCreateEndUser() {
  const invalidate = useInvalidateEndUsers();
  const mutation = $api.useMutation("post", "/api/end-users", {
    meta: { errorHandledByCaller: true },
    onSuccess: () => {
      void invalidate();
    },
  });
  return mutationInSpace(mutation, useCurrentSpaceId());
}

export function useUpdateEndUser() {
  const invalidate = useInvalidateEndUsers();
  const mutation = $api.useMutation("patch", "/api/end-users/{id}", {
    meta: { errorHandledByCaller: true },
    onSuccess: invalidate,
  });
  return mutationInSpace(mutation, useCurrentSpaceId());
}

export function useDeleteEndUser() {
  const invalidate = useInvalidateEndUsers();
  const mutation = $api.useMutation("delete", "/api/end-users/{id}", {
    onSuccess: () => {
      void invalidate();
    },
  });
  return mutationInSpace(mutation, useCurrentSpaceId());
}
