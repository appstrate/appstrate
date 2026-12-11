// SPDX-License-Identifier: Apache-2.0

/**
 * The shape of a route's access declaration, shared by the four frames' tables. Pure data: the
 * API's `spa-route-access` test imports the tables, so nothing here may reach React.
 */

import type { CorePermission } from "@appstrate/core/permissions";
import type { StudioRest } from "../../lib/addresses";

/** A permission as the API guard spells it; module strings ride the open arm. */
export type Permission = CorePermission | (string & {});

export type RouteAccess = {
  /** Module feature flag (`features.<key>`) without which the route does not exist. */
  readonly feature?: string;
  /** Module feature flags of which at least one must be on, or the route does not exist. */
  readonly anyFeature?: readonly string[];
  /** Absent in a personal space: the server refuses its writes there (409 `personal_space_*`). */
  readonly teamSpaceOnly?: true;
  /**
   * Under « Tous les espaces » the route reads every space (the chat: sessions acting across
   * spaces): it opens where some space admits it; in a space, that space decides.
   */
  readonly spansSpaces?: true;
} & (
  | {
      readonly anyOf: readonly Permission[];
      /** OpenAPI operationIds the page is built on. */
      readonly operations: readonly string[];
    }
  | {
      /** Why no permission of the space in scope decides this route. */
      readonly open: string;
    }
);

/** The scopes a Studio route accepts in its `:space` segment. */
export type StudioScopeKind = "all" | "space";

export type StudioRouteAccess = RouteAccess & {
  readonly scopes: readonly StudioScopeKind[];
  /**
   * A resource of one space (a run, a schedule, a file, a notification): switching to another
   * space lands on this page of the new scope instead (spec §7).
   */
  readonly switchTo?: StudioRest;
};

/** Every scope: a list, a package page, a resource read across spaces. */
export const ANY_SCOPE = ["all", "space"] as const satisfies readonly StudioScopeKind[];
/** One space only: the not-found screen under `/s/all` (space settings, a creation form). */
export const SPACE_SCOPE = ["space"] as const satisfies readonly StudioScopeKind[];

export const OWN_ACCOUNT: RouteAccess = {
  open: "the caller's own account; no org or space permission",
};
