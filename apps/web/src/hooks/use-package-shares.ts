// SPDX-License-Identifier: Apache-2.0

import { useQueryClient } from "@tanstack/react-query";
import { $api } from "../api/client";
import { splitPackageRef } from "../lib/package-paths";
import { useInvalidatePackageActivation } from "./use-library";

/** Places a package in a team space (`POST …/shares`); every write changes what the recipient sees, so the libraries refresh. */
export function useSharePackage() {
  const invalidate = useInvalidatePackageActivation();
  return $api.useMutation("post", "/api/packages/{scope}/{name}/shares", {
    meta: { errorHandledByCaller: true },
    onSuccess: invalidate,
  });
}

/**
 * Removes a package from one target (the sharer withdrawing a placement, or the recipient leaving
 * it): the server drops the row, its settings, and disables its schedules there. `target` is the
 * space id. `remove` reports through its callbacks; `removeAsync` is awaited by a caller that
 * shows the refusal itself (`errorHandledByCaller`).
 */
export function useRemovePackageFromSpace({
  errorHandledByCaller,
}: { errorHandledByCaller?: true } = {}) {
  const revoke = $api.useMutation("delete", "/api/packages/{scope}/{name}/shares/{spaceId}", {
    meta: errorHandledByCaller ? { errorHandledByCaller } : undefined,
  });
  const invalidate = useInvalidatePackageActivation();
  const qc = useQueryClient();
  const params = (removal: { packageId: string; target: string }) => ({
    params: { path: { ...splitPackageRef(removal.packageId), spaceId: removal.target } },
  });
  return {
    isPending: revoke.isPending,
    remove: (
      removal: { packageId: string; target: string },
      options?: { onSuccess?: () => void; leavesPage?: boolean },
    ) =>
      revoke.mutate(params(removal), {
        onSuccess: () => {
          // A caller leaving the removed package's page only marks queries stale: refetching
          // that page now would 404, and the next page refetches what it mounts.
          if (options?.leavesPage) void qc.invalidateQueries({ refetchType: "none" });
          else invalidate();
          options?.onSuccess?.();
        },
      }),
    removeAsync: async (removal: { packageId: string; target: string }) => {
      await revoke.mutateAsync(params(removal));
      invalidate();
    },
  };
}
