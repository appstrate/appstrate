// SPDX-License-Identifier: Apache-2.0

/**
 * Refuses a URL holding a NUL: PostgreSQL stores none, so no identifier, slug, cursor or search of
 * a path or query matches one, and the query that binds it fails. The other text it refuses, an
 * unpaired surrogate, has no percent-encoding.
 */

import type { MiddlewareHandler } from "hono";
import { ApiError } from "../lib/errors.ts";

export function storableUrl(): MiddlewareHandler {
  return async (c, next) => {
    if (!c.req.url.includes("%00")) return next();
    const named = [...new URL(c.req.url).searchParams].find((pair) =>
      pair.some((text) => text.includes("\0")),
    );
    throw new ApiError({
      status: 400,
      code: "nul_in_url",
      title: "Invalid Request",
      detail: `The ${named ? `query parameter '${named[0]}'` : "path"} holds a NUL character (%00)`,
      ...(named ? { param: named[0] } : {}),
    });
  };
}
