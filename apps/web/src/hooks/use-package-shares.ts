// SPDX-License-Identifier: Apache-2.0

import { useQueryClient } from "@tanstack/react-query";
import { $api } from "../api/client";
import { splitPackageRef } from "../lib/package-paths";
import { useInvalidatePackageActivation } from "./use-library";

const removalParams = (packageId: string, spaceId: string) => ({
  params: { path: { ...splitPackageRef(packageId), spaceId } },
});

/** Removes a package from one target (the sharer withdrawing an audience, or the recipient leaving a placement): the server drops the row, its settings, and disables its schedules there. `target` is the space id. */
export function useRemovePackageFromSpace() {
  const revoke = $api.useMutation("delete", "/api/packages/{scope}/{name}/shares/{spaceId}");
  const invalidate = useInvalidatePackageActivation();
  const qc = useQueryClient();
  return {
    isPending: revoke.isPending,
    remove: (
      removal: { packageId: string; target: string },
      options?: { onSuccess?: () => void; leavesPage?: boolean },
    ) =>
      revoke.mutate(removalParams(removal.packageId, removal.target), {
        onSuccess: () => {
          // A caller leaving the removed package's page only marks queries stale: refetching
          // that page now would 404, and the next page refetches what it mounts.
          if (options?.leavesPage) void qc.invalidateQueries({ refetchType: "none" });
          else invalidate();
          options?.onSuccess?.();
        },
      }),
  };
}
