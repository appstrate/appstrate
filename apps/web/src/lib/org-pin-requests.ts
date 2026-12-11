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

/**
 * The answers of {@link spacePinResetRequests}: the schedules disabled across the spaces that
 * answered, and the first refusal, if any.
 */
export function settledPinResets(
  results: readonly PromiseSettledResult<{ data?: { schedules_disabled_count: number } }>[],
): { disabled: number; rejected: PromiseRejectedResult | undefined } {
  return {
    disabled: results.reduce(
      (sum, result) =>
        sum +
        (result.status === "fulfilled" ? (result.value.data?.schedules_disabled_count ?? 0) : 0),
      0,
    ),
    rejected: results.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    ),
  };
}
