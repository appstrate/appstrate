// SPDX-License-Identifier: Apache-2.0

import type { PackageType } from "@appstrate/core/validation";
import { packagePermission } from "@appstrate/core/permissions";

type SpaceOption = { id: string; name: string; permissions: string[]; personal?: boolean };

/**
 * The spaces a package may be moved INTO: everything but its current home
 * (`packages.home_space_id`, RBAC spec §6.9) and any PERSONAL space, where the
 * caller holds what the server demands of the destination (`moveHomePermissions`).
 * Not the same as "is a member": `GET /api/spaces` also lists `closed` spaces
 * nobody joined, with an empty permission array.
 *
 * A personal space passes the permission test but the API answers 409
 * `home_move_into_personal_space` (§3.6), so it is not offered.
 */
export function writableDestinations<T extends SpaceOption>(
  spaces: readonly T[] | undefined,
  type: PackageType,
  homeSpaceId: string | null | undefined,
): T[] {
  const required = moveHomePermissions(type);
  return (spaces ?? []).filter(
    (space) =>
      space.id !== homeSpaceId &&
      !space.personal &&
      required.every((permission) => space.permissions.includes(permission)),
  );
}

/**
 * Whether the owner select of « Accès » is the reader's: they write the package in its home
 * (`home_writable`), it is not a system package, and an integration's home also grants
 * `integrations:configure` (its OAuth clients move with it). The destinations are
 * {@link writableDestinations}.
 */
export function mayMoveHome(
  pkg: { type: PackageType; source: string; home_writable: boolean; home_space_id: string | null },
  grants: (spaceId: string, permission: string) => boolean,
): boolean {
  if (!pkg.home_writable || pkg.source === "system") return false;
  if (pkg.type !== "integration") return true;
  return !!pkg.home_space_id && grants(pkg.home_space_id, "integrations:configure");
}

/**
 * What moving a package's home asks in each of its two homes: the type's `write`, and for an
 * integration `integrations:configure` too, its OAuth clients moving with it. Asked whether or not
 * it has clients, which the caller cannot always tell.
 */
function moveHomePermissions(type: PackageType): string[] {
  const write = packagePermission(type, "write");
  return type === "integration" ? [write, "integrations:configure"] : [write];
}

/**
 * The enabled schedules of `homeSpaceId` that withdrawing the package from it would disable.
 * Until a count is available the dialog still explains the consequence of the move.
 */
export function previousHomeSchedules(
  schedules: readonly { spaceId: string; enabled: boolean }[] | undefined,
  homeSpaceId: string,
  opts: { readable: boolean; isError: boolean },
): number | "unknown" {
  if (!opts.readable || opts.isError || !schedules) return "unknown";
  return schedules.filter((s) => s.spaceId === homeSpaceId && s.enabled).length;
}
