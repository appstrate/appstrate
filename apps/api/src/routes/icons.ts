// SPDX-License-Identifier: Apache-2.0

/**
 * The icons the platform draws for its own tokens, served from its own origin so that neither a
 * browser of the platform nor an external MCP client asks a third-party host for one. Public —
 * outside `/api/`, so the auth pipeline skips it — read-only and stateless: each file is built
 * from the Lucide set embedded in the image.
 */

import { Hono } from "hono";
import { notFound } from "../lib/errors.ts";
import { lucideIconSvg } from "../lib/lucide-icons.ts";

const FILE_PATTERN = /^([a-z0-9]+(?:-[a-z0-9]+)*)\.svg$/;

export function createIconsRouter() {
  const router = new Hono();
  router.get("/lucide/:file", (c) => {
    const name = FILE_PATTERN.exec(c.req.param("file"))?.[1];
    const svg = name === undefined ? undefined : lucideIconSvg(name);
    if (svg === undefined) throw notFound("Icon not found");
    return new Response(svg, {
      headers: {
        "Content-Type": "image/svg+xml",
        "Cache-Control": "public, max-age=604800",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      },
    });
  });
  return router;
}
