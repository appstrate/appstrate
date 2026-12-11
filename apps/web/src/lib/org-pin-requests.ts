// SPDX-License-Identifier: Apache-2.0

import { splitPackageRef } from "./package-paths";

/** The organization's pin of `agentPackageId` for `integrationId` (`…/org-integrations/{scope}/{name}/pins/{agentPackageId}`). */
export function orgPinRequest(integrationId: string, agentPackageId: string) {
  return { params: { path: { ...splitPackageRef(integrationId), agentPackageId } } };
}
