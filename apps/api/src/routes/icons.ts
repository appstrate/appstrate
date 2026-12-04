// SPDX-License-Identifier: Apache-2.0

/**
 * The icons of the Iconify sets the platform holds, served from its own origin in the format of
 * Iconify's API (`/{prefix}.json?icons=a,b`), which the SPA's icon loader reads in its place: no
 * browser of the platform asks a third-party host for an icon. Public — outside `/api/`, so the
 * auth pipeline skips it — read-only and stateless.
 */

import { Hono } from "hono";
import { z } from "zod";
import { invalidRequest, notFound } from "../lib/errors.ts";
import { iconSet, iconShape, type IconShape } from "../lib/iconify-icons.ts";

/** Long, not immutable: a dependency bump may redraw an icon. */
const CACHE_CONTROL = "public, max-age=604800";

const FILE_PATTERN = /^([a-z0-9]+(?:-[a-z0-9]+)*)\.json$/;

/** Most names one request reads; Iconify's loader splits a longer list over several. */
export const MAX_ICONS_PER_REQUEST = 100;

const ICON_NAMES = z
  .string()
  .transform((value) => [...new Set(value.split(","))])
  .pipe(
    z
      .array(z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Icon names are kebab-case"))
      .max(MAX_ICONS_PER_REQUEST),
  );

export function createIconsRouter() {
  const router = new Hono();
  router.get("/:file", async (c) => {
    const prefix = FILE_PATTERN.exec(c.req.param("file"))?.[1];
    const set = prefix === undefined ? undefined : await iconSet(prefix);
    if (set === undefined) throw notFound("Icon set not found");
    const parsed = ICON_NAMES.safeParse(c.req.query("icons") ?? "");
    if (!parsed.success) {
      throw invalidRequest(parsed.error.issues[0]?.message ?? "Invalid icons", "icons");
    }
    const icons: Record<string, IconShape> = {};
    const missing: string[] = [];
    for (const name of parsed.data) {
      const shape = iconShape(set, name);
      if (shape) icons[name] = shape;
      else missing.push(name);
    }
    c.header("Cache-Control", CACHE_CONTROL);
    c.header("X-Content-Type-Options", "nosniff");
    return c.json({ prefix, icons, ...(missing.length > 0 ? { not_found: missing } : {}) });
  });
  return router;
}
