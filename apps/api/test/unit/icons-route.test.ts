// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import { Hono } from "hono";
import { createIconsRouter } from "../../src/routes/icons.ts";
import { errorHandler } from "../../src/middleware/error-handler.ts";
import type { AppEnv } from "../../src/types/index.ts";

const app = new Hono<AppEnv>();
app.onError(errorHandler);
app.route("/icons", createIconsRouter());

describe("GET /icons/lucide/:file", () => {
  it("serves a Lucide icon as a cacheable, non-sniffable SVG with a closed CSP", async () => {
    const res = await app.request("/icons/lucide/bot.svg");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/svg+xml");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=604800");
    expect(res.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
    const svg = await res.text();
    expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"')).toBe(true);
    expect(svg).toContain("<path");
    expect(svg).not.toContain("<script");
  });

  it("serves an alias of the set as the icon it points to", async () => {
    const alias = await app.request("/icons/lucide/activity-square.svg");
    const parent = await app.request("/icons/lucide/square-activity.svg");
    expect(alias.status).toBe(200);
    expect(await alias.text()).toBe(await parent.text());
  });

  it("refuses an unknown icon and a file that is not `<name>.svg`", async () => {
    for (const file of ["no-such-icon-anywhere.svg", "bot", "bot.png", "Bot.svg", "..%2Fbot.svg"]) {
      const res = await app.request(`/icons/lucide/${file}`);
      expect(res.status).toBe(404);
    }
  });
});
