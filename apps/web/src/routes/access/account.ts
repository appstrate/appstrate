// SPDX-License-Identifier: Apache-2.0

/**
 * The Account frame's routes: what concerns the person only, outside any organization. Pure data
 * (see `./types.ts`).
 */

import { OWN_ACCOUNT, type RouteAccess } from "./types";

export const ACCOUNT_ROUTES = {
  "/account": {
    open: "layout only: the index opens the rail's first entry",
  },
  "/account/general": OWN_ACCOUNT,
  "/account/appearance": OWN_ACCOUNT,
  "/account/security": OWN_ACCOUNT,
  // Every connection the reader owns, across all their organizations (`GET /api/me/connections`).
  "/account/connections": OWN_ACCOUNT,
  "/account/devices": { ...OWN_ACCOUNT, feature: "oidc" },
} as const satisfies Record<string, RouteAccess>;
