// SPDX-License-Identifier: Apache-2.0

import type { RoleObject } from "../hooks/use-roles";

/** The preset with the smallest permission set holding any of `needs`; catalogue order breaks ties. Null when none does, when `needs` is empty, or when the catalogue is unread. */
export function lowestPresetGranting<R extends Pick<RoleObject, "kind" | "key" | "permissions">>(
  needs: readonly string[],
  catalog: readonly R[] | undefined,
): R | null {
  let lowest: R | null = null;
  for (const role of catalog ?? []) {
    if (role.kind !== "preset" || !needs.some((p) => role.permissions.includes(p))) continue;
    if (!lowest || role.permissions.length < lowest.permissions.length) lowest = role;
  }
  return lowest;
}
