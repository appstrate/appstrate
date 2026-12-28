// SPDX-License-Identifier: Apache-2.0

/**
 * Who reaches each route of the signed-in app. Pure: `apps/api/test/unit/spa-route-access.test.ts`
 * imports it to pin `anyOf` to the operations' guards.
 */

import { ALL_SPACES, type StudioSpace } from "./addresses";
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

function isStudioRoute(path: RoutePath): path is keyof typeof STUDIO_ROUTES {
  return Object.prototype.hasOwnProperty.call(STUDIO_ROUTES, path);
}

/** A Studio route declares the scopes it accepts (space settings: a space only). */
export function acceptsScope(path: RoutePath, space: StudioSpace | null): boolean {
  if (!isStudioRoute(path) || space === null) return true;
  const { scopes }: StudioRouteAccess = STUDIO_ROUTES[path];
  return scopes.includes(space === ALL_SPACES ? "all" : "space");
}

/** A page the same from every space, opened where some space admits it (`readsAcrossSpaces`). */
export function readsAcrossSpaces(path: RoutePath): boolean {
  return (ROUTE_ACCESS[path] as RouteAccess).readsAcrossSpaces === true;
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
