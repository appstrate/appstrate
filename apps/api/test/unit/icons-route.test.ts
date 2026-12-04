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
  it("serves a Lucide icon as an SVG with a closed CSP", async () => {
    const res = await app.request("/icons/lucide/bot.svg");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/svg+xml");
    expect(res.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
    expect(await res.text()).toContain("<svg");
  });

  it("refuses an unknown icon and a file that is not `<name>.svg`", async () => {
    for (const file of ["no-such-icon-anywhere.svg", "bot", "bot.png", "Bot.svg", "..%2Fbot.svg"]) {
      const res = await app.request(`/icons/lucide/${file}`);
      expect(res.status).toBe(404);
    }
  });
});
