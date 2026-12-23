// SPDX-License-Identifier: Apache-2.0

/**
 * Access log. Writes the matched route PATTERN, never the path or query string:
 * both carry bearer tokens (`/invite/:token/accept`, `/api/auth/reset-password/<token>`,
 * signed `?token=` URLs). `durationMs` is time-to-headers for a streamed response.
 */

import type { Context, Next } from "hono";
import { matchedRoutes, routePath } from "hono/route";
import { findTargetHandler, isMiddleware } from "hono/utils/handler";
import type { Logger } from "@appstrate/core/logger";
import type { AppEnv } from "../types/index.ts";
import { logger } from "../lib/logger.ts";

/** The pattern of the endpoint the request matched: its first handler that is
 *  not middleware, or this middleware's own wildcard when nothing answers.
 *  `routePath(c)` alone names that wildcard always, even after `next()`. */
function endpointPattern(c: Context<AppEnv>): string {
  const endpoint = matchedRoutes(c).find((r) => !isMiddleware(findTargetHandler(r.handler)));
  return endpoint?.path ?? routePath(c);
}

export function accessLog(log: Logger = logger) {
  return async (c: Context<AppEnv>, next: Next) => {
    const start = performance.now();
    await next();
    log.debug("request", {
      requestId: c.get("requestId"),
      method: c.req.method,
      route: endpointPattern(c),
      status: c.res.status,
      durationMs: Math.round(performance.now() - start),
    });
  };
}
