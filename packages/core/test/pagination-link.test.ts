// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { Hono, type Handler } from "hono";
import { setCursorLinkHeader, setAfterLinkHeader } from "../src/pagination-link.ts";

const ORIGIN = "https://app.example.com";

async function linkFor(path: string, set: Handler): Promise<string | null> {
  const app = new Hono();
  app.get("/list", set);
  const res = await app.request(`http://10.0.0.1:3000${path}`);
  return res.headers.get("Link");
}

describe("pagination links", () => {
  it("roots next/prev cursor links on the public origin, replacing stale cursors", async () => {
    const link = await linkFor("/list?limit=2&endingBefore=x", (c) => {
      setCursorLinkHeader({
        c,
        publicOrigin: ORIGIN,
        hasMore: true,
        lastId: "b",
        firstId: "a",
        hasPrev: true,
      });
      return c.body(null, 204);
    });
    expect(link).toBe(
      `<${ORIGIN}/list?limit=2&startingAfter=b>; rel="next", <${ORIGIN}/list?limit=2&endingBefore=a>; rel="prev"`,
    );
  });

  it("emits an after link carrying the caller's other params", async () => {
    const link = await linkFor("/list?limit=2&after=3", (c) => {
      setAfterLinkHeader({ c, publicOrigin: ORIGIN, hasMore: true, lastId: 9 });
      return c.body(null, 204);
    });
    expect(link).toBe(`<${ORIGIN}/list?limit=2&after=9>; rel="next"`);
  });

  it("sets no header when no page follows", async () => {
    const link = await linkFor("/list", (c) => {
      setCursorLinkHeader({ c, publicOrigin: ORIGIN, hasMore: false, lastId: "b" });
      setAfterLinkHeader({ c, publicOrigin: ORIGIN, hasMore: false, lastId: 9 });
      return c.body(null, 204);
    });
    expect(link).toBeNull();
  });
});
