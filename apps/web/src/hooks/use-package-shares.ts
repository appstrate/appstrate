// SPDX-License-Identifier: Apache-2.0

import { useQueryClient } from "@tanstack/react-query";
import { $api, client } from "../api/client";
import { splitPackageRef } from "../lib/package-paths";
import { spaceHeader } from "../lib/scoping-headers";
import { useInvalidatePackageActivation, usePackageActSpaceOf } from "./use-library";

/**
 * Withdraws `packageId` from `spaceId` (`DELETE …/shares/{spaceId}`): the home's share or the
 * space's deactivation grant. Named from `actSpace` (`usePackageActSpaceOf`).
 */
export async function removePackageFromSpace(
  packageId: string,
  spaceId: string,
  actSpace: string | null,
) {
  await client.DELETE("/api/packages/{scope}/{name}/shares/{spaceId}", {
    params: { path: { ...splitPackageRef(packageId), spaceId } },
    ...spaceHeader(actSpace),
  });
}

/** Removes a package from one target (the sharer withdrawing an audience, or the recipient leaving a placement): the server drops the row, its settings, and disables its schedules there. `target` is the space id. */
export function useRemovePackageFromSpace() {
  const revoke = $api.useMutation("delete", "/api/packages/{scope}/{name}/shares/{spaceId}");
  const invalidate = useInvalidatePackageActivation();
  const qc = useQueryClient();
  const actSpaceOf = usePackageActSpaceOf();
  return {
    isPending: revoke.isPending,
    remove: (
      removal: { packageId: string; target: string },
      options?: { onSuccess?: () => void; leavesPage?: boolean },
    ) =>
      revoke.mutate(
        {
          params: { path: { ...splitPackageRef(removal.packageId), spaceId: removal.target } },
          ...spaceHeader(actSpaceOf(removal.packageId)),
        },
        {
          onSuccess: () => {
            // A caller leaving the removed package's page only marks queries stale: refetching
            // that page now would 404, and the next page refetches what it mounts.
            if (options?.leavesPage) void qc.invalidateQueries({ refetchType: "none" });
            else invalidate();
            options?.onSuccess?.();
          },
        },
      ),
  };
}
