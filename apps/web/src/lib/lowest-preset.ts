// SPDX-License-Identifier: Apache-2.0

import type { RoleObject } from "../hooks/use-roles";

/**
 * The preset to suggest to `current` (the reader's role, as the catalogue lists it) refused
 * `needs`: the one with the smallest permission set holding one of `needs` and every permission
 * of `current`, so taking it removes nothing; catalogue order breaks ties. Null when no preset
 * does, when `needs` is empty, or when the catalogue or the role's entry in it is unread.
 */
export function lowestPresetGranting<R extends Pick<RoleObject, "kind" | "permissions">>(
  needs: readonly string[],
  current: Pick<RoleObject, "permissions"> | undefined,
  catalog: readonly R[] | undefined,
): R | null {
  if (!current) return null;
  let lowest: R | null = null;
  for (const role of catalog ?? []) {
    if (
      role.kind !== "preset" ||
      !needs.some((p) => role.permissions.includes(p)) ||
      !current.permissions.every((p) => role.permissions.includes(p))
    ) {
      continue;
    }
    if (!lowest || role.permissions.length < lowest.permissions.length) lowest = role;
  }
  return lowest;
}
