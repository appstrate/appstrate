// SPDX-License-Identifier: Apache-2.0

import { catalogRoleValue, spaceRoleValue } from "../hooks/use-roles";
import type { SpaceMemberObject } from "../hooks/use-space-members";
import type { components } from "../api/client";

type RoleEntry = Pick<components["schemas"]["RoleObject"], "kind" | "key" | "id" | "permissions">;

/**
 * The members a connection request can name: those whose role in the space holds
 * `integrations:connect`. A member whose role is not known (no role row, roles not readable) is
 * kept: the server refuses a recipient who cannot connect, and says so under the field.
 */
export function connectableMembers(
  members: readonly SpaceMemberObject[],
  roles: readonly RoleEntry[] | undefined,
): SpaceMemberObject[] {
  if (!roles) return [...members];
  const connecting = new Set(
    roles.filter((r) => r.permissions.includes("integrations:connect")).map(catalogRoleValue),
  );
  return members.filter((m) => !m.role || connecting.has(spaceRoleValue(m.role)));
}
