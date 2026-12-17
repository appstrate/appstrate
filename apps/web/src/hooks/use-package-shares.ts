// SPDX-License-Identifier: Apache-2.0

import { client } from "../api/client";
import { splitPackageRef } from "../lib/package-paths";
import { scopeHeader } from "../lib/scoping-headers";

/** The home's share or the space's deactivation grant, named from `actSpace`. */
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
