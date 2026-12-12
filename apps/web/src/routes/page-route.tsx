// SPDX-License-Identifier: Apache-2.0

/**
 * One gated page of a frame's route table: `RouteGate` reads the route's declaration
 * (`lib/route-access.ts`) and draws the page's own skeleton while its permissions or its chunk load.
 */

import { Suspense, type ReactNode } from "react";
import { Route } from "react-router-dom";
import { RouteGate } from "../components/route-gate";
import type { RoutePath } from "../lib/route-access";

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

/** A settings layout route: its index opens the first entry its rail lists, each child gates itself. */
export function layoutRoute(
  path: RoutePath,
  layout: ReactNode,
  pending: ReactNode,
  index: ReactNode,
  children: ReactNode,
) {
  return (
    <Route
      key={path}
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
