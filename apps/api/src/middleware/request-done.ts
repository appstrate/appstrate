// SPDX-License-Identifier: Apache-2.0

/**
 * `request_done` — the closing frame of a mutating request on the caller's change feed
 * (`GET /api/realtime/changes`).
 *
 * After a dashboard session's POST / PUT / PATCH / DELETE answers below 400, this sends
 * `pg_notify('request_done', { request_id, user_id })` and waits for it before the response
 * leaves. The request's own writes committed before the handler returned, so Postgres delivers
 * every `resource_change` frame they caused (`notify_resource_change`) ahead of this one: on the
 * feed, `request_done` means "your echo has fully arrived".
 *
 * The response then carries `Appstrate-Echo: request_done` — and only then. A client waits for
 * its echo only on a response carrying the header, so a mutation this middleware does not cover
 * (another credential, a refusal, a route mounted ahead of it, a failed notify) never leaves it
 * waiting for a frame that will not come.
 *
 * A failed notify is logged and costs the request nothing but the header. A write a handler
 * leaves running after its response (fire-and-forget) is not covered: its frames may arrive
 * after `request_done`.
 */

import type { Context, Next } from "hono";
import { sql } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { getErrorMessage } from "@appstrate/core/errors";
import { isInternalDispatch } from "../lib/internal-dispatch.ts";
import { logger } from "../lib/logger.ts";
import type { AppEnv } from "../types/index.ts";

/** The response header that promises a `request_done` frame for this request's `Request-Id`. */
export const ECHO_HEADER = "Appstrate-Echo";

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** Paths that never announce: the feed itself and Better Auth, which ends its own chain. */
function excluded(path: string): boolean {
  return path.startsWith("/api/realtime/") || path.startsWith("/api/auth/");
}

/** Sends `request_done`; injected in tests to make the notify fail. */
export type NotifyRequestDone = (payload: { request_id: string; user_id: string }) => Promise<void>;

const pgNotifyRequestDone: NotifyRequestDone = async (payload) => {
  await db.execute(sql`SELECT pg_notify('request_done', ${JSON.stringify(payload)})`);
};

export function requestDone(notify: NotifyRequestDone = pgNotifyRequestDone) {
  return async (c: Context<AppEnv>, next: Next) => {
    await next();
    if (!MUTATING_METHODS.has(c.req.method) || excluded(c.req.path)) return;
    if (c.get("authMethod") !== "session") return;
    // The MCP endpoint re-enters the platform in-process with the caller's cookie: the outer
    // request announces itself, the inner ones carry ids no client ever sees.
    if (isInternalDispatch(c.req.raw.headers)) return;
    if (c.res.status >= 400) return;
    const user = c.get("user");
    if (!user) return;
    try {
      await notify({ request_id: c.get("requestId"), user_id: user.id });
    } catch (err) {
      logger.warn("request_done notify failed", {
        requestId: c.get("requestId"),
        error: getErrorMessage(err),
      });
      return;
    }
    c.header(ECHO_HEADER, "request_done");
  };
}
