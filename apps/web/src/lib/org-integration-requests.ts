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

/** The organization header its reads are keyed by (`useOrgOnlyScope`). */
type OrgHeader = { "X-Org-Id": string | undefined };

/** {@link orgPinRequest} as the organization's pin read is keyed: with the org header. */
export function orgPinRead(integrationId: string, agentPackageId: string, header: OrgHeader) {
  return { params: { ...orgPinRequest(integrationId, agentPackageId).params, header } };
}

/** {@link orgIntegrationRequest} as the organization's default read is keyed: with the org header. */
export function orgDefaultRead(integrationId: string, header: OrgHeader) {
  return { params: { ...orgIntegrationRequest(integrationId).params, header } };
}
