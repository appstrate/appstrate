// SPDX-License-Identifier: Apache-2.0

import { useMatches } from "react-router";
import type { SettingsScope } from "../lib/route-access";

export type OrganizationLayout = "catalogue" | "onboarding" | "settings";

/**
 * What a route declares on the tree (`handle`), inherited by the routes under it: the deepest
 * declaration wins (`routeHandleOf`).
 */
export interface RouteHandle {
  /** Opened without belonging to an organization (`OrgGate` sends one with none to the onboarding). */
  orgLess?: true;
  /** The layout the Organization shell draws; absent, the settings'. */
  organizationLayout?: OrganizationLayout;
  /** The settings scope its pages belong to. */
  settingsScope?: SettingsScope;
  /** A rail shell's index: on a phone, the rail's list is its page. */
  sectionList?: true;
}

/** What an address's matched routes declare, root first. */
export function routeHandleOf(handles: readonly unknown[]): RouteHandle {
  return handles.reduce<RouteHandle>(
    (folded, handle) =>
      typeof handle === "object" && handle !== null ? { ...folded, ...handle } : folded,
    {},
  );
}

/**
 * What the signed-in tree declares at the current address: under an auth state's tree
 * (`SessionRoot`), the router still matches the signed-in one.
 */
export function useRouteHandle(): RouteHandle {
  return routeHandleOf(useMatches().map((match) => match.handle));
}
