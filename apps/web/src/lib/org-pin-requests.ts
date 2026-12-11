// SPDX-License-Identifier: Apache-2.0

import { splitPackageRef } from "./package-paths";
import { spaceHeader } from "./scoping-headers";

/** The organization's pin of `agentPackageId` for `integrationId` (`…/org-integrations/{scope}/{name}/pins/{agentPackageId}`). */
export function orgPinRequest(integrationId: string, agentPackageId: string) {
  return { params: { path: { ...splitPackageRef(integrationId), agentPackageId } } };
}

/**
 * One `DELETE /api/integrations/{packageId}/pins/{agentPackageId}` per space, sent in that space:
 * deleting its own pin returns it to the organization's.
 */
export function spacePinResetRequests(
  integrationId: string,
  agentPackageId: string,
  spaceIds: readonly string[],
) {
  return spaceIds.map((spaceId) => ({
    params: { path: { packageId: integrationId, agentPackageId } },
    ...spaceHeader(spaceId),
  }));
}
