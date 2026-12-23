// SPDX-License-Identifier: Apache-2.0

import type { MiddlewareHandler } from "hono";
import { untrustedOriginRefusal } from "@appstrate/mcp-transport";
import { getAppConfig } from "../lib/app-config.ts";
import type { AppEnv } from "../types/index.ts";

/**
 * The Origin rule of the platform's MCP endpoints ({@link untrustedOriginRefusal}): a page of an
 * origin other than `APP_URL` or `TRUSTED_ORIGINS` is answered 403, whatever its method or
 * credential. Mounted by `applyAuthPipeline`, ahead of authentication.
 */
export function mcpOriginGuard(): MiddlewareHandler<AppEnv> {
  return async (c, next) =>
    untrustedOriginRefusal(c.req.raw, getAppConfig().trustedOrigins) ?? next();
}
