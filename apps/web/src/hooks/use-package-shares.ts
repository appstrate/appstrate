// SPDX-License-Identifier: Apache-2.0

import { client } from "../api/client";
import { splitPackageRef } from "../lib/package-paths";
import { scopeHeader } from "../lib/scoping-headers";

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
    params: {
      path: { ...splitPackageRef(packageId), spaceId },
      header: scopeHeader({ spaceId: actSpace }),
    },
  });
}
