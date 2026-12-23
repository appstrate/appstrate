// SPDX-License-Identifier: Apache-2.0

import type { Context, MiddlewareHandler } from "hono";
import { beginStreamAuthorization } from "../services/realtime.ts";
import type { AppEnv } from "../types/index.ts";

/** The authorization of each request whose answer stays open, begun by {@link beginAuthorization}. */
const authorizations = new WeakMap<Context, ReturnType<typeof beginStreamAuthorization>>();

/**
 * Mounted ahead of the first read of the credential, for every request whose answer stays open: a
 * revocation committed while the request is judged is known as soon as the stream opens. A request
 * that opens none abandons it; once open, abandoning is a no-op.
 */
export const beginAuthorization: MiddlewareHandler<AppEnv> = async (c, next) => {
  const auth = beginStreamAuthorization();
  authorizations.set(c, auth);
  try {
    await next();
  } finally {
    auth.abandon();
  }
};

export const authorizationOf = (c: Context) => authorizations.get(c)!;
