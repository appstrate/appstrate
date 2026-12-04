// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import { Hono } from "hono";
import { createIconsRouter, MAX_ICONS_PER_REQUEST } from "../../src/routes/icons.ts";
import { errorHandler } from "../../src/middleware/error-handler.ts";
import type { AppEnv } from "../../src/types/index.ts";

const app = new Hono<AppEnv>();
app.onError(errorHandler);
app.route("/icons", createIconsRouter());

describe("GET /icons/:prefix.json", () => {
  it("serves the icons asked for in the format of Iconify's API, cacheable and non-sniffable", async () => {
    const res = await app.request("/icons/logos.json?icons=slack-icon,github-icon");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toStartWith("application/json");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=604800");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    const body = (await res.json()) as {
      prefix: string;
      icons: Record<string, { body: string; width: number; height: number }>;
      not_found?: string[];
    };
    expect(body.prefix).toBe("logos");
    expect(Object.keys(body.icons).sort()).toEqual(["github-icon", "slack-icon"]);
    expect(body.icons["slack-icon"]?.body).toContain("<path");
    expect(body.icons["slack-icon"]?.width).toBe(256);
    expect(body.not_found).toBeUndefined();
  });

  it("serves an alias under its own name, and lists the names the set lacks", async () => {
    const res = await app.request("/icons/simple-icons.json?icons=amazonaws,no-such-icon");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      icons: Record<string, { body: string }>;
      not_found?: string[];
    };
    const parent = (await (
      await app.request("/icons/simple-icons.json?icons=amazonwebservices")
    ).json()) as { icons: Record<string, { body: string }> };
    expect(body.icons.amazonaws).toEqual(parent.icons.amazonwebservices!);
    expect(body.not_found).toEqual(["no-such-icon"]);
  });

  it("refuses a set the platform does not hold, and a file that is not `<prefix>.json`", async () => {
    for (const file of ["devicon.json", "logos", "logos.svg", "Logos.json", "..%2Flogos.json"]) {
      const res = await app.request(`/icons/${file}?icons=react`);
      expect(res.status).toBe(404);
    }
  });

  it("refuses a missing, malformed or oversized `icons` list", async () => {
    const tooMany = Array.from({ length: MAX_ICONS_PER_REQUEST + 1 }, (_, i) => `i${i}`).join(",");
    for (const query of ["", "?icons=", "?icons=Slack", "?icons=a,,b", `?icons=${tooMany}`]) {
      const res = await app.request(`/icons/logos.json${query}`);
      expect(res.status).toBe(400);
      expect(res.headers.get("Content-Type")).toStartWith("application/problem+json");
    }
  });
});
