// SPDX-License-Identifier: Apache-2.0

import type { MiddlewareHandler } from "hono";
import { parseBearer } from "@appstrate/core/bearer";
import { untrustedOriginRefusal } from "@appstrate/mcp-transport";
import { getAppConfig } from "../lib/app-config.ts";
import type { AppEnv } from "../types/index.ts";

/**
 * {@link untrustedOriginRefusal}, trusting `APP_URL` and `TRUSTED_ORIGINS`, for a request that
 * relies on the session cookie: the only credential a browser attaches by itself. A bearer is
 * judged on its own, since a hosted client may send an origin of its own with it.
 */
export function mcpOriginGuard(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const reliesOnCookie =
      c.req.header("Cookie") !== undefined && parseBearer(c.req.header("Authorization")) === null;
    if (!reliesOnCookie) return next();
    return untrustedOriginRefusal(c.req.raw, getAppConfig().trustedOrigins) ?? next();
  };
}
