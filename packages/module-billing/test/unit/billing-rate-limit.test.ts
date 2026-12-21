// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { Hono } from "hono";
import { ApiError } from "@appstrate/core/api-errors";
import { createBillingRoutes } from "../../src/routes/billing.ts";

describe("billing rate limit", () => {
  for (const path of ["/api/billing/checkout", "/api/billing/plan", "/api/billing/portal"]) {
    it(`renders the platform limiter's refusal on ${path}`, async () => {
      const limits: number[] = [];
      // What the platform's limiter throws: both `retryAfter` and its header.
      const router = createBillingRoutes("http://localhost:3000", (maxPerMinute) => {
        limits.push(maxPerMinute);
        return async () => {
          throw new ApiError({
            status: 429,
            code: "rate_limited",
            title: "Rate Limited",
            detail: "Too many requests. Please try again shortly.",
            retryAfter: 42,
            headers: { "Retry-After": "42", "RateLimit-Policy": "5;w=60" },
          });
        };
      });
      const app = new Hono<{ Variables: { permissions: ReadonlySet<string> } }>();
      app.use(async (c, next) => {
        c.set("permissions", new Set(["billing:manage"]));
        await next();
      });
      app.route("/", router);

      const res = await app.request(path, { method: "POST" });

      expect(limits).toEqual([5, 5, 5]);
      expect(res.status).toBe(429);
      expect(res.headers.get("content-type")).toBe("application/problem+json");
      expect(res.headers.get("retry-after")).toBe("42");
      expect(res.headers.get("ratelimit-policy")).toBe("5;w=60");
      expect(((await res.json()) as { code: string }).code).toBe("rate_limited");
    });
  }
});
