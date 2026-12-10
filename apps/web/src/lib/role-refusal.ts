// SPDX-License-Identifier: Apache-2.0

/**
 * A role refusal, in one form everywhere it is said: what the reader's role (named) refuses, the
 * lowest preset allowing it and keeping the role's rights when one is known, and whom to ask. A
 * team space's role is granted by its administrators; a personal space's by the organization (its
 * default or a per-member override), as « Mon accès » says. The role is blamed only when it is
 * known and lacks the deed's permissions; otherwise the refusal says the deed is unavailable,
 * naming no role.
 */

import type { TFunction } from "i18next";
import { routeVerdict, ROUTE_ACCESS, type RoutePath } from "./route-access";

/** « Mon accès »: the reader's role in the organization and in each space they can enter. */
export const MY_ACCESS_PATH = "/org-settings/my-access" satisfies RoutePath;

/** The search parameter of « Mon accès » naming the space whose rights its modal shows. */
export const MY_ACCESS_SPACE_PARAM = "spaceRights";

/** « Mon accès », showing the rights of `spaceId` when one is named: where a refusal points. */
export function myAccessPath(spaceId: string | null): string {
  return spaceId === null
    ? MY_ACCESS_PATH
    : `${MY_ACCESS_PATH}?${new URLSearchParams({ [MY_ACCESS_SPACE_PARAM]: spaceId }).toString()}`;
}

/** What listing files asks of the role. */
export const FILES_READ = ["files:read"] as const;
/** What connecting an account asks of the role. */
export const INTEGRATIONS_CONNECT = ["integrations:connect"] as const;

/** What a refusal names besides what it refuses. */
export interface RoleRefusalFacts {
  /** The reader's role in the space, named; null while the space is not listed or holds none. */
  role: string | null;
  /**
   * The lowest preset allowing the deed and keeping every right of the reader's role; null when
   * no preset does or the catalogue is unread.
   */
  needed: string | null;
  /** The space is the reader's personal one: the organization sets its role. */
  personal: boolean;
  /** The refusing space's label; null while it is not listed. */
  space: string | null;
  /** The refusing space's id; null while it is not listed. */
  spaceId: string | null;
  /** The refusing space is not the working one, or « Tous les espaces » is on: the text names it. */
  elsewhere: boolean;
  /** The role holds one of the deed's permissions: what refuses is not the role. */
  held: boolean;
}

/**
 * The refusal is the role's: a known role lacking every permission the deed asks. Such a refusal,
 * in any space, points to that space's rights in « Mon accès » (`myAccessPath(facts.spaceId)`):
 * a role is known only once its space is listed, so its id is then too.
 */
export const blamesRole = (facts: RoleRefusalFacts): facts is RoleRefusalFacts & { role: string } =>
  facts.role !== null && !facts.held;

/**
 * What `refusal` (a namespaced key taking `{{role}}`, written without its final stop) says: the
 * role named in parentheses, then its space when `elsewhere`. A refusal that is not the role's
 * says the deed is unavailable there instead.
 */
export function roleRefusedClause(t: TFunction, refusal: string, facts: RoleRefusalFacts): string {
  if (!blamesRole(facts)) {
    return facts.space
      ? t("common:roleRefusal.unavailableIn", { space: facts.space })
      : t("common:roleRefusal.unavailable");
  }
  const role =
    facts.elsewhere && facts.space
      ? t("common:roleRefusal.roleIn", { role: facts.role, space: facts.space })
      : t("common:roleRefusal.role", { role: facts.role });
  return t(refusal, { role });
}

/**
 * The refusal sentence (`roleRefusedClause`), closed by the needed-role clause or the plain stop,
 * then whom to ask; `then`, a key, adds a last sentence to a refusal of the role.
 */
export function roleRefusalText(
  t: TFunction,
  refusal: string,
  facts: RoleRefusalFacts,
  then?: string,
): string {
  const refused = roleRefusedClause(t, refusal, facts);
  if (!blamesRole(facts)) return t("common:roleRefusal.plain", { refused });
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
  return then ? `${sentence} ${ask} ${t(then)}` : `${sentence} ${ask}`;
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
