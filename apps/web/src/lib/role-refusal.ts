// SPDX-License-Identifier: Apache-2.0

/**
 * A role refusal, in one form everywhere it is said: what the reader's role (named) refuses, the
 * lowest preset allowing it when one is known, and whom to ask. A team space's role is granted by
 * its administrators; a personal space's by the organization (its default or a per-member
 * override), as « Mon accès » says. The role is blamed only when it is known and lacks the deed's
 * permissions; otherwise the refusal says the deed is unavailable, naming no role.
 */

import type { TFunction } from "i18next";
import { routeVerdict, ROUTE_ACCESS, type RoutePath } from "./route-access";

/** « Mon accès »: the reader's role and rights in the working space, where a refusal points. */
export const MY_ACCESS_PATH = "/workspace-settings/my-access" satisfies RoutePath;

/** What listing files asks of the role. */
export const FILES_READ = ["files:read"] as const;
/** What connecting an account asks of the role. */
export const INTEGRATIONS_CONNECT = ["integrations:connect"] as const;

/** What a refusal names besides what it refuses. */
export interface RoleRefusalFacts {
  /** The reader's role in the space, named. */
  role: string;
  /** The lowest preset allowing the deed; null when no preset does or the catalogue is unread. */
  needed: string | null;
  /** The space is the reader's personal one: the organization sets its role. */
  personal: boolean;
  /** The refusing space's label; null while it is not listed. */
  space: string | null;
  /** The refusing space is not the working one, or « Tous les espaces » is on: the text names it. */
  elsewhere: boolean;
  /** The reader holds a role in the listed space: there is a role to name. */
  resolved: boolean;
  /** That role holds one of the deed's permissions: what refuses is not the role. */
  held: boolean;
}

/** The refusal is the role's: a known role lacking every permission the deed asks. */
export const blamesRole = (facts: RoleRefusalFacts): boolean => facts.resolved && !facts.held;

/**
 * A refusal by the reader's role in the working space points to « Mon accès », which shows that
 * space's role; another space's, or an unavailability, does not.
 */
export const pointsToMyAccess = (facts: RoleRefusalFacts): boolean =>
  blamesRole(facts) && !facts.elsewhere;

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
