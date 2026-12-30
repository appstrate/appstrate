// SPDX-License-Identifier: Apache-2.0

import type { Context, MiddlewareHandler } from "hono";
import type { AppEnv } from "../types/index.ts";
import { ApiError } from "../lib/errors.ts";
import { isInternalDispatch } from "../lib/internal-dispatch.ts";

/** The dashboard's own cookie session, used by the dashboard itself. */
export function isDashboardSession(c: Context<AppEnv>): boolean {
  return c.get("authMethod") === "session" && !isInternalDispatch(c.req.raw.headers);
}

/** Refuses every credential but {@link isDashboardSession}'s. */
export function assertDashboardSession(c: Context<AppEnv>): void {
  if (isDashboardSession(c)) return;
  throw new ApiError({
    status: 403,
    code: "dashboard_session_required",
    title: "Dashboard Session Required",
    detail: "This is done from the dashboard, signed in as a person.",
  });
}

/**
 * Refuses every credential but the dashboard's own cookie session, used by the dashboard itself.
 * What a space lets its agents run, or which organization an account joins, is decided by a
 * person looking at the screen: an API key, an OIDC/MCP/CLI token or a run's bearer acts for
 * the user without that person reading what is decided. The MCP endpoint also takes a cookie session and re-enters
 * the platform with it in-process: that request carries the internal-dispatch marker and is
 * refused too (the routes are also kept out of the MCP catalog).
 */
export const requireDashboardSession: MiddlewareHandler<AppEnv> = async (c, next) => {
  assertDashboardSession(c);
  return next();
};
