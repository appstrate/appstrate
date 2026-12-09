// SPDX-License-Identifier: Apache-2.0

/**
 * A role refusal, in one form everywhere it is said: what the reader's role (named) refuses, the
 * lowest preset allowing it when one is known, and whom to ask. A team space's role is granted by
 * its administrators; a personal space's by the organization (its default or a per-member
 * override), as « Mon accès » says.
 */

import type { TFunction } from "i18next";
import { routeVerdict, ROUTE_ACCESS, type RoutePath } from "./route-access";

/** « Mon accès »: the reader's role and rights in the working space, where a refusal points. */
export const MY_ACCESS_PATH = "/workspace-settings/my-access";

/** What a refusal names besides what it refuses. */
export interface RoleRefusalFacts {
  /** The reader's role in the space, named. */
  role: string;
  /** The lowest preset allowing the deed; null when no preset does or the catalogue is unread. */
  needed: string | null;
  /** The space is the reader's personal one: the organization sets its role. */
  personal: boolean;
}

/**
 * The refusal sentence: `refusal` is a namespaced key taking `{{role}}` (and `values`), written
 * without its final stop, which the needed-role clause or the plain stop closes.
 */
export function roleRefusalText(
  t: TFunction,
  refusal: string,
  facts: RoleRefusalFacts,
  values: Record<string, string> = {},
): string {
  const refused = t(refusal, { ...values, role: facts.role });
  const sentence = facts.needed
    ? t("common:roleRefusal.needs", { refused, role: facts.needed })
    : t("common:roleRefusal.plain", { refused });
  const ask = facts.needed
    ? facts.personal
      ? t("common:roleRefusal.askOrgAdminFor")
      : t("common:roleRefusal.askSpaceAdminFor")
    : facts.personal
      ? t("common:roleRefusal.askOrgAdmin")
      : t("common:roleRefusal.askSpaceAdmin");
  return `${sentence} ${ask}`;
}

/** What an action needs of a space: a permission, or a route that opens there. */
export type SpaceNeed = { permission: string } | { route: RoutePath };

/** The permissions any of which meets `need`. */
export function needPermissions(need: SpaceNeed): readonly string[] {
  if ("permission" in need) return [need.permission];
  const access = ROUTE_ACCESS[need.route];
  return "anyOf" in access ? access.anyOf : [];
}

interface RefusingSpace {
  id: string;
  permissions: readonly string[];
  shows_studio: boolean;
  personal: boolean;
}

/**
 * Whether `space` refuses `need` by the reader's role alone: the deed's object is there (`among`,
 * when given) and the role does not meet the need — the permission is not held, or the route
 * exists in that space and the role does not open it. Any other cause is not the role's.
 */
export function roleRefusesIn(
  space: RefusingSpace,
  need: SpaceNeed,
  among: readonly string[] | undefined,
  features: Readonly<Record<string, boolean | undefined>>,
): boolean {
  if (among && !among.includes(space.id)) return false;
  const can = (permission: string) => space.permissions.includes(permission);
  if ("permission" in need) return !can(need.permission);
  return routeVerdict(need.route, can, space.shows_studio, features, space.personal) === "denied";
}
