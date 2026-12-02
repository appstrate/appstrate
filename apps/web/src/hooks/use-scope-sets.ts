// SPDX-License-Identifier: Apache-2.0

/**
 * Permission sets: the organization's named lists of an auth's scopes. The connect dialog reads
 * them through the space route; the integration's admins read and write them through the org routes.
 */

import { useQueries, useQueryClient } from "@tanstack/react-query";
import { $api, type components } from "../api/client";
import { invalidatePaths } from "../lib/query-keys";
import { isQueryInFlight } from "../lib/query-state";
import { splitPackageRef } from "../lib/package-paths";
import { useOrgOnlyScope, useSpaceReadScope } from "./use-org-scope";
import {
  CONNECTION_REQUESTS_PATH,
  RECEIVED_CONNECTION_REQUESTS_PATH,
} from "./use-connection-requests";
import { invalidateNotificationQueries } from "./use-notifications";

export type IntegrationScopeSet = components["schemas"]["IntegrationScopeSet"];

const SPACE_SCOPE_SETS = "/api/integrations/{packageId}/auths/{authKey}/scope-sets";
const ORG_SCOPE_SETS = "/api/org-integrations/{scope}/{name}/auths/{authKey}/scope-sets";
const ORG_SCOPE_SET = "/api/org-integrations/{scope}/{name}/scope-sets/{scopeSetId}";

const select = (envelope: { data: IntegrationScopeSet[] }) => envelope.data;

/** The sets a person connecting can tick, from the space's view of the organization's list. */
export function useScopeSets(packageId: string | undefined, authKey: string | undefined) {
  const scope = useSpaceReadScope("integrations:read");
  return $api.useQuery(
    "get",
    SPACE_SCOPE_SETS,
    {
      params: {
        path: { packageId: packageId ?? "", authKey: authKey ?? "" },
        header: scope.header,
      },
    },
    { enabled: scope.enabled && !!packageId && !!authKey, select },
  );
}

/** The sets of several auths at once (the request form's), under the keys {@link useScopeSets} reads. */
export function useScopeSetsByAuth(packageId: string, authKeys: readonly string[]) {
  const scope = useSpaceReadScope("integrations:read");
  return useQueries({
    queries: authKeys.map((authKey) =>
      $api.queryOptions(
        "get",
        SPACE_SCOPE_SETS,
        { params: { path: { packageId, authKey }, header: scope.header } },
        { enabled: scope.enabled, select },
      ),
    ),
    combine: (results) => ({
      isLoading: results.some(isQueryInFlight),
      error: results.find((result) => result.error)?.error ?? null,
      byAuth: Object.fromEntries(authKeys.map((key, i) => [key, results[i]?.data ?? []])),
    }),
  });
}

/** The organization's own list of an auth, for its admins (`org-integrations:configure`). */
export function useOrgScopeSets(packageId: string, authKey: string) {
  const scope = useOrgOnlyScope();
  return $api.useQuery(
    "get",
    ORG_SCOPE_SETS,
    {
      params: {
        path: { ...splitPackageRef(packageId), authKey },
        header: scope.header,
      },
    },
    { enabled: scope.enabled, select },
  );
}

/**
 * A write moves both lists (the admin's and the one the connect dialog reads) and the connection
 * requests, which show the set's name and derive their status from its scopes; a change of
 * scopes sends notifications again and a deletion removes them.
 */
function useInvalidateScopeSets({ notices }: { notices: boolean }) {
  const qc = useQueryClient();
  return () => {
    void invalidatePaths(qc, [
      SPACE_SCOPE_SETS,
      ORG_SCOPE_SETS,
      CONNECTION_REQUESTS_PATH,
      RECEIVED_CONNECTION_REQUESTS_PATH,
    ]);
    if (notices) invalidateNotificationQueries(qc);
  };
}

export function useCreateScopeSet() {
  return $api.useMutation("post", ORG_SCOPE_SETS, {
    // The editor shows a taken name under the field.
    meta: { errorHandledByCaller: true },
    onSuccess: useInvalidateScopeSets({ notices: false }),
  });
}

export function useUpdateScopeSet() {
  return $api.useMutation("patch", ORG_SCOPE_SET, {
    meta: { errorHandledByCaller: true },
    onSuccess: useInvalidateScopeSets({ notices: true }),
  });
}

export function useDeleteScopeSet() {
  return $api.useMutation("delete", ORG_SCOPE_SET, {
    onSuccess: useInvalidateScopeSets({ notices: true }),
  });
}
