// SPDX-License-Identifier: Apache-2.0

/**
 * One gated page of a level's route table: `RouteGate` reads the route's declaration
 * (`lib/route-access.ts`) and draws the page's own skeleton while its permissions or its chunk load.
 */

import { Suspense, type ReactNode } from "react";
import { Route } from "react-router-dom";
import { RouteGate } from "../components/route-gate";
import type { RoutePath } from "../lib/route-access";

/** The id of the route each level's table mounts its shell on, read by `shell-coherence.test.tsx`. */
export const SHELL_ROUTE_ID = {
  instance: "shell:instance",
  account: "shell:account",
  organization: "shell:organization",
  work: "shell:work",
} as const;

/** A page and the skeleton its route draws while its permissions or its chunk load. */
export type PageEntry = { page: ReactNode; skeleton: ReactNode };

export function pageRoute(path: RoutePath, page: ReactNode, skeleton: ReactNode) {
  return (
    <Route
      key={path}
      path={path}
      element={
        <RouteGate path={path} pending={skeleton}>
          <Suspense fallback={skeleton}>{page}</Suspense>
        </RouteGate>
      }
    />
  );
}

/** One `pageRoute` per entry of a level's table. */
export function pageRoutes<P extends RoutePath>(table: Record<P, PageEntry>) {
  return (Object.keys(table) as P[]).map((path) =>
    pageRoute(path, table[path].page, table[path].skeleton),
  );
}

/**
 * A settings layout route: its index opens the first entry its rail lists, each child gates itself.
 * `id` names it when it is also a level's shell (`SHELL_ROUTE_ID`, the Account table's).
 */
export function layoutRoute(
  path: RoutePath,
  layout: ReactNode,
  pending: ReactNode,
  index: ReactNode,
  children: ReactNode,
  id?: string,
) {
  return (
    <Route
      key={path}
      id={id}
      path={path}
      element={
        <RouteGate path={path} pending={pending}>
          {layout}
        </RouteGate>
      }
    >
      <Route index element={index} />
      {children}
    </Route>
  );
}
