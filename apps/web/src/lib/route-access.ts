// SPDX-License-Identifier: Apache-2.0

/**
 * Who reaches each route of the signed-in app, read by `RouteGate` and the shell's links. The
 * routes are declared per level (`routes/access/{work,organization,account}.ts`); this module
 * joins them under their full patterns. `anyOf` is pinned to the operations' guards by
 * `apps/api/test/unit/spa-route-access.test.ts`. Pure data: that API test imports it, so nothing
 * here may reach React.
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

/**
 * Addresses a signed-in reader opens without belonging to an organization (`OrgGate` sends one with
 * none to the onboarding everywhere else): the welcome, the org-less onboarding steps (create,
 * waiting; `/o/<org>/onboarding/…` names one), an invitation, the auth callback, and the Account
 * shell, which concerns the person outside any organization (spec §3).
 */
const ORG_GATE_BYPASS = ["/welcome", "/onboarding", "/invite", "/auth/callback", "/account"];

export function bypassesOrgGate(pathname: string): boolean {
  return ORG_GATE_BYPASS.some((prefix) => isUnder(pathname, prefix));
}

/** Which groups the Organization shell's rail draws, and how wide its page is. */
export type OrganizationLayout = "catalogue" | "onboarding" | "settings";

/**
 * The Organization shell's layout for an address (`rest`, what follows `/o/<org>/`): the
 * catalogue's (its kinds, a package's sheet), the onboarding's (its steps), else the settings'
 * (the organization's, « Moi ici »). The address picks; the routes do not know.
 */
export function organizationLayoutOf(rest: string): OrganizationLayout {
  if (isUnder(rest, "onboarding")) return "onboarding";
  return isUnder(rest, "catalogue") || isUnder(rest, "packages") ? "catalogue" : "settings";
}

function isStudioRoute(path: RoutePath): path is keyof typeof STUDIO_ROUTES {
  return Object.prototype.hasOwnProperty.call(STUDIO_ROUTES, path);
}

/**
 * Whether a route accepts `space` in its `:space` segment: a Studio route declares it (space
 * settings: a space only), every other route names no space.
 */
export function acceptsScope(path: RoutePath, space: StudioSpace | null): boolean {
  if (!isStudioRoute(path) || space === null) return true;
  const { scopes }: StudioRouteAccess = STUDIO_ROUTES[path];
  return scopes.includes(space === ALL_SPACES ? "all" : "space");
}

/** What switching a single-space resource's page to another space lands on; `undefined` for any other page. */
export function switchFallbackOf(path: RoutePath): StudioRouteAccess["switchTo"] {
  return isStudioRoute(path) ? (STUDIO_ROUTES[path] as StudioRouteAccess).switchTo : undefined;
}

/** The settings scopes: each one is a rail group of the shell drawing it. */
export type SettingsScope = "organization" | "me" | "workspace" | "account";

/** Each scope's index: its layout route, which opens the first entry the rail lists. */
export const SETTINGS_INDEX = {
  organization: "/o/:org/settings",
  me: "/o/:org/me",
  workspace: "/o/:org/s/:space/settings",
  account: "/account",
} as const satisfies Record<SettingsScope, RoutePath>;

/** The settings scope a concrete URL lies under; `undefined` outside every scope. */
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

/**
 * A rail shell's index itself, not one of its pages: on a phone, the rail's list is its page. A
 * settings scope's index (the organization's, « Moi ici », the account's) or the catalogue's.
 */
export function isSectionListIndex(pathname: string): boolean {
  const address = readAddress(pathname);
  if (address.level === "account") return address.rest === "";
  // A space's index is no list: its sections are the Studio sidebar's group.
  return (
    address.level === "organization" &&
    (address.rest === "settings" || address.rest === "me" || address.rest === "catalogue")
  );
}

/**
 * Whether a set of grants opens a gated route: its own permissions, and for the Studio's screens
 * a role that shows the Studio (`showsStudio`, a display attribute of the role in that space; a
 * role that hides it keeps the chat and every other product).
 */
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
