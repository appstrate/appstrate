// SPDX-License-Identifier: Apache-2.0

import { splitPackageRef } from "./package-paths";

/** The organization's level of `integrationId` (`…/org-integrations/{scope}/{name}/…`). */
export function orgIntegrationRequest(integrationId: string) {
  return { params: { path: splitPackageRef(integrationId) } };
}

/** The organization's pin of `agentPackageId` for `integrationId` (`…/pins/{agentPackageId}`). */
export function orgPinRequest(integrationId: string, agentPackageId: string) {
  return { params: { path: { ...splitPackageRef(integrationId), agentPackageId } } };
}
