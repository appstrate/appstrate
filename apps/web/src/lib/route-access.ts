// SPDX-License-Identifier: Apache-2.0

/**
 * Who reaches each route of the signed-in app. Pure: `apps/api/test/unit/spa-route-access.test.ts`
 * imports it to pin `anyOf` to the operations' guards.
 */

import { ALL_SPACES, readAddress, type StudioSpace } from "./addresses";
import { ACCOUNT_ROUTES } from "../routes/access/account";
import { ORGANIZATION_ROUTES } from "../routes/access/organization";
import { CHAT_ROUTES, STUDIO_ROUTES } from "../routes/access/work";
import type { Permission, RouteAccess, StudioRouteAccess } from "../routes/access/types";

export const ROUTE_ACCESS = {
  ...STUDIO_ROUTES,
  ...CHAT_ROUTES,
  ...ORGANIZATION_ROUTES,
  ...ACCOUNT_ROUTES,
} satisfies Record<string, RouteAccess>;

export type RoutePath = keyof typeof ROUTE_ACCESS;

/** `path` is `prefix` or lies below it, segment by segment (`/catalogueX` is not under `/catalogue`). */
export const isUnder = (path: string, prefix: string) =>
  path === prefix || path.startsWith(`${prefix}/`);

/** Opened without belonging to an organization (`OrgGate` sends one with none to the onboarding). */
const ORG_GATE_BYPASS = ["/welcome", "/onboarding", "/invite", "/auth/callback", "/account"];

export function bypassesOrgGate(pathname: string): boolean {
  return ORG_GATE_BYPASS.some((prefix) => isUnder(pathname, prefix));
}

export type OrganizationLayout = "catalogue" | "onboarding" | "settings";

export function organizationLayoutOf(rest: string): OrganizationLayout {
  if (isUnder(rest, "onboarding")) return "onboarding";
  return isUnder(rest, "catalogue") || isUnder(rest, "packages") ? "catalogue" : "settings";
}

function isStudioRoute(path: RoutePath): path is keyof typeof STUDIO_ROUTES {
  return Object.prototype.hasOwnProperty.call(STUDIO_ROUTES, path);
}

/** A Studio route declares the scopes it accepts (space settings: a space only). */
export function acceptsScope(path: RoutePath, space: StudioSpace | null): boolean {
  if (!isStudioRoute(path) || space === null) return true;
  const { scopes }: StudioRouteAccess = STUDIO_ROUTES[path];
  return scopes.includes(space === ALL_SPACES ? "all" : "space");
}

export function switchFallbackOf(path: RoutePath): StudioRouteAccess["switchTo"] {
  return isStudioRoute(path) ? (STUDIO_ROUTES[path] as StudioRouteAccess).switchTo : undefined;
}

export type SettingsScope = "organization" | "me" | "workspace" | "account";

/** Each scope's index: its layout route, which opens the first entry the rail lists. */
export const SETTINGS_INDEX = {
  organization: "/o/:org/settings",
  me: "/o/:org/me",
  workspace: "/o/:org/s/:space/settings",
  account: "/account",
} as const satisfies Record<SettingsScope, RoutePath>;

export function settingsScopeFromPath(pathname: string): SettingsScope | undefined {
  const address = readAddress(pathname);
  switch (address.level) {
    case "account":
      return "account";
    case "organization":
      if (isUnder(address.rest, "settings")) return "organization";
      return isUnder(address.rest, "me") ? "me" : undefined;
    case "work":
      return isUnder(address.rest, "settings") ? "workspace" : undefined;
    default:
      return undefined;
  }
}

/** A rail shell's index: on a phone, the rail's list is its page. */
export function isSectionListIndex(pathname: string): boolean {
  const address = readAddress(pathname);
  if (address.level === "account") return address.rest === "";
  // A space's index is no list: its sections are the Studio sidebar's group.
  return (
    address.level === "organization" &&
    (address.rest === "settings" || address.rest === "me" || address.rest === "catalogue")
  );
}

/** For the Studio's screens also a role showing the Studio (one hiding it keeps the chat). */
export function grantsRoute(
  path: RoutePath,
  can: (permission: Permission) => boolean,
  showsStudio: boolean,
): boolean {
  const access: RouteAccess = ROUTE_ACCESS[path];
  if (!("anyOf" in access)) return false;
  return access.anyOf.some(can) && (!isStudioRoute(path) || showsStudio);
}

/** `absent`: the route does not exist here (module not loaded, or team-space route in a personal space). */
export type RouteVerdict = "absent" | "granted" | "denied";

export function routeVerdict(
  path: RoutePath,
  can: (permission: Permission) => boolean,
  showsStudio: boolean,
  features: Readonly<Record<string, boolean | undefined>>,
  inPersonalSpace: boolean,
): RouteVerdict {
  const access: RouteAccess = ROUTE_ACCESS[path];
  if (access.feature && !features[access.feature]) return "absent";
  if (access.anyFeature && !access.anyFeature.some((flag) => features[flag])) return "absent";
  if (access.teamSpaceOnly && inPersonalSpace) return "absent";
  if ("open" in access) return "granted";
  return grantsRoute(path, can, showsStudio) ? "granted" : "denied";
}
