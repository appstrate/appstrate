// SPDX-License-Identifier: Apache-2.0

import { matchRoutes } from "react-router";
import { appRoutes } from "../routes/session.tsx";
import { routeHandleOf, type RouteHandle } from "../hooks/use-route-handle.ts";

const ROUTES = appRoutes(true);

/**
 * What the app's tree (`routes/session.tsx`) declares at `url`, signed in. Import after the window
 * the tables read on import is installed (`installThemeEnv`).
 */
export function routeHandleAt(url: string): RouteHandle {
  return routeHandleOf((matchRoutes(ROUTES, url) ?? []).map((match) => match.route.handle));
}
