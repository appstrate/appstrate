// SPDX-License-Identifier: Apache-2.0

// Pure data: the API's `spa-route-access` test imports the access tables, so nothing here may reach React.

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
  /** Under « Tous les espaces » it opens where some space admits it; in a space, that space decides. */
  readonly spansSpaces?: true;
  /**
   * Opens where some space admits it, in a space too: a package's page, whose content answers from
   * any space where the package is placed and the reader holds the read (RBAC spec §6.8), and the
   * reader's own assistant. What it does in the working space gates itself there.
   */
  readonly readsAcrossSpaces?: true;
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

export type StudioScopeKind = "all" | "space";

export type StudioRouteAccess = RouteAccess & {
  readonly scopes: readonly StudioScopeKind[];
  /** A resource of one space: switching space lands on this page of the new scope instead. */
  readonly switchTo?: StudioRest;
};

/** Every scope: a list, a package page, a resource read across spaces. */
export const ANY_SCOPE = ["all", "space"] as const satisfies readonly StudioScopeKind[];
/** One space only: the not-found screen under `/s/all` (space settings, a creation form). */
export const SPACE_SCOPE = ["space"] as const satisfies readonly StudioScopeKind[];

export const OWN_ACCOUNT: RouteAccess = {
  open: "the caller's own account; no org or space permission",
};
