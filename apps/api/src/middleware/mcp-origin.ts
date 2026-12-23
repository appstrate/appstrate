// SPDX-License-Identifier: Apache-2.0

import type { MiddlewareHandler } from "hono";
import { untrustedOriginRefusal } from "@appstrate/mcp-transport";
import { getAppConfig } from "../lib/app-config.ts";
import type { AppEnv } from "../types/index.ts";

/** {@link untrustedOriginRefusal}, trusting `APP_URL` and `TRUSTED_ORIGINS`. */
export function mcpOriginGuard(): MiddlewareHandler<AppEnv> {
  return async (c, next) =>
    untrustedOriginRefusal(c.req.raw, getAppConfig().trustedOrigins) ?? next();
}
