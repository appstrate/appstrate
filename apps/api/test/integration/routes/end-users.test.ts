// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect, beforeEach } from "bun:test";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { createTestContext, authHeaders, type TestContext } from "../../helpers/auth.ts";
import { eq } from "drizzle-orm";
import { auditEvents, endUsers } from "@appstrate/db/schema";
import { prefixedId } from "@appstrate/db/ids";

const app = getTestApp();

describe("End-Users API", () => {
  let ctx: TestContext;
  let apiKeyRaw: string;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "testorg" });

    // Create an API key via the real endpoint (cookie auth)
    const res = await app.request("/api/api-keys", {
      method: "POST",
      headers: {
        ...authHeaders(ctx),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name: "End-User Test Key",
      }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as any;
    apiKeyRaw = body.key;
  });

  function apiKeyHeaders(extra?: Record<string, string>) {
    return { Authorization: `Bearer ${apiKeyRaw}`, ...extra };
  }

  it("names an unsupported query parameter", async () => {
    const res = await app.request("/api/end-users?nope=1", { headers: apiKeyHeaders() });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ param: "nope" });
  });

  describe("POST /api/end-users", () => {
    it("creates an end-user with name and email", async () => {
      const res = await app.request("/api/end-users", {
        method: "POST",
        headers: { ...apiKeyHeaders(), "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Alice",
          email: "alice@example.com",
        }),
      });

      expect(res.status).toBe(201);
      const body = (await res.json()) as any;
      expect(body.id).toBeDefined();
      expect(body.id).toStartWith("eu_");
      expect(body.name).toBe("Alice");
      expect(body.email).toBe("alice@example.com");
    });

    it("includes Appstrate-Version response header", async () => {
      const res = await app.request("/api/end-users", {
        method: "POST",
        headers: { ...apiKeyHeaders(), "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Version Test" }),
      });

      expect(res.status).toBe(201);
      expect(res.headers.get("Appstrate-Version")).toBeDefined();
      expect(res.headers.get("Appstrate-Version")).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });

    it("returns 401 without authentication", async () => {
      const res = await app.request("/api/end-users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "No Auth" }),
      });

      expect(res.status).toBe(401);
    });

    it("rejects unknown top-level keys with 400 unknown_field (strict schema)", async () => {
      const res = await app.request("/api/end-users", {
        method: "POST",
        headers: { ...apiKeyHeaders(), "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Strict", role: "admin" }),
      });

      expect(res.status).toBe(400);
      const body = (await res.json()) as {
        code?: string;
        errors?: Array<{ code?: string }>;
      };
      expect(body.code).toBe("validation_failed");
      expect(body.errors?.some((e) => e.code === "unknown_field")).toBe(true);
    });
  });

  describe("GET /api/end-users", () => {
    it("lists end-users", async () => {
      // Create two end-users
      await app.request("/api/end-users", {
        method: "POST",
        headers: { ...apiKeyHeaders(), "Content-Type": "application/json" },
        body: JSON.stringify({ name: "User A", email: "a@example.com" }),
      });
      await app.request("/api/end-users", {
        method: "POST",
        headers: { ...apiKeyHeaders(), "Content-Type": "application/json" },
        body: JSON.stringify({ name: "User B", email: "b@example.com" }),
      });

      const res = await app.request("/api/end-users", {
        headers: apiKeyHeaders(),
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(body.data).toBeArray();
      expect(body.data.length).toBeGreaterThanOrEqual(2);
    });

    it("filters by substring search across name/email", async () => {
      await app.request("/api/end-users", {
        method: "POST",
        headers: { ...apiKeyHeaders(), "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Zaphod Beeblebrox", email: "zaphod@example.com" }),
      });
      await app.request("/api/end-users", {
        method: "POST",
        headers: { ...apiKeyHeaders(), "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Arthur Dent", email: "arthur@example.com" }),
      });

      const res = await app.request("/api/end-users?q=zaph", {
        headers: apiKeyHeaders(),
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(body.data).toHaveLength(1);
      expect(body.data[0].name).toBe("Zaphod Beeblebrox");
    });

    it("treats SQL wildcards and backslashes as literal search text", async () => {
      for (const name of ["A%_\\\\B", "AxyzB"]) {
        const created = await app.request("/api/end-users", {
          method: "POST",
          headers: { ...apiKeyHeaders(), "Content-Type": "application/json" },
          body: JSON.stringify({ name }),
        });
        expect(created.status).toBe(201);
      }
      for (const q of ["%", "_", "\\\\"]) {
        const res = await app.request("/api/end-users?" + new URLSearchParams({ q, limit: "1" }), {
          headers: apiKeyHeaders(),
        });
        const body = (await res.json()) as { data: { name: string }[]; hasMore: boolean };
        expect(res.status).toBe(200);
        expect(body.data.map((row) => row.name)).toEqual(["A%_\\\\B"]);
        expect(body.hasMore).toBe(false);
      }
    });

    describe("?limit", () => {
      // The spec declares `minimum: 1, maximum: 100, default: 20`; a value outside it never
      // reaches the query, where a NaN limit would drop the clause and return every row.
      const PAGE = 20;

      beforeEach(async () => {
        await db.insert(endUsers).values(
          Array.from({ length: PAGE + 1 }, (_, i) => ({
            id: `eu_limitprobe_${String(i).padStart(2, "0")}`,
            spaceId: ctx.defaultSpaceId,
            orgId: ctx.orgId,
            name: `Probe ${i}`,
          })),
        );
      });

      it.each([
        ["abc", "non-numeric"],
        ["-5", "below the minimum"],
        ["0", "below the minimum"],
        ["1.5", "not an integer"],
        ["1e9", "above the maximum"],
      ])("refuses ?limit=%s (%s), naming `limit`", async (value) => {
        const res = await app.request(`/api/end-users?limit=${value}`, {
          headers: apiKeyHeaders(),
        });

        expect(res.status).toBe(400);
        const body = (await res.json()) as { code: string; param?: string };
        expect(body).toMatchObject({ code: "invalid_request", param: "limit" });
      });

      it("serves the default page size when limit is absent", async () => {
        const res = await app.request("/api/end-users", { headers: apiKeyHeaders() });

        const body = (await res.json()) as { data: unknown[]; hasMore: boolean };
        expect(body.data).toHaveLength(PAGE);
        expect(body.hasMore).toBe(true);
      });

      it("honours a valid limit", async () => {
        const res = await app.request("/api/end-users?limit=3", {
          headers: apiKeyHeaders(),
        });

        expect(res.status).toBe(200);
        const body = (await res.json()) as any;
        expect(Object.keys(body).sort()).toEqual(["data", "hasMore", "object"]);
        expect(body.data).toHaveLength(3);
        expect(body.hasMore).toBe(true);
      });
    });
  });

  describe("GET /api/end-users/:id", () => {
    it("returns a single end-user by ID", async () => {
      const createRes = await app.request("/api/end-users", {
        method: "POST",
        headers: { ...apiKeyHeaders(), "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Bob", email: "bob@example.com" }),
      });
      const created = (await createRes.json()) as any;

      const res = await app.request(`/api/end-users/${created.id}`, {
        headers: apiKeyHeaders(),
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(body.id).toBe(created.id);
      expect(body.name).toBe("Bob");
    });
  });

  describe("PATCH /api/end-users/:id", () => {
    it("updates end-user name", async () => {
      const createRes = await app.request("/api/end-users", {
        method: "POST",
        headers: { ...apiKeyHeaders(), "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Original", email: "orig@example.com" }),
      });
      const created = (await createRes.json()) as any;

      const res = await app.request(`/api/end-users/${created.id}`, {
        method: "PATCH",
        headers: { ...apiKeyHeaders(), "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Updated" }),
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(body.name).toBe("Updated");
    });

    it("clears a field sent as null, leaves an absent one, and audits what was applied", async () => {
      const [seeded] = await db
        .insert(endUsers)
        .values(
          ["one", "two"].map((n) => ({
            id: prefixedId("eu"),
            orgId: ctx.orgId,
            spaceId: ctx.defaultSpaceId,
            name: `Name ${n}`,
            email: `${n}@example.com`,
            externalId: `ext-${n}`,
          })),
        )
        .returning();
      const patch = (id: string, body: unknown) =>
        app.request(`/api/end-users/${id}`, {
          method: "PATCH",
          headers: { ...apiKeyHeaders(), "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });

      const res = await patch(seeded!.id, { email: null, externalId: null });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ name: "Name one", email: null, externalId: null });
      const [row] = await db.select().from(endUsers).where(eq(endUsers.id, seeded!.id));
      expect(row).toMatchObject({ name: "Name one", email: null, externalId: null });

      const [audit] = await db
        .select({ after: auditEvents.after })
        .from(auditEvents)
        .where(eq(auditEvents.action, "end_user.updated"));
      expect(audit!.after).toEqual({ email: null, externalId: null });

      // No external id is not a value two end-users can collide on.
      const [other] = await db.select().from(endUsers).where(eq(endUsers.externalId, "ext-two"));
      const second = await patch(other!.id, { name: null, externalId: null });
      expect(second.status).toBe(200);
      expect(await second.json()).toMatchObject({ name: null, email: "two@example.com" });
    });

    describe("metadata", () => {
      const keys = (count: number, prefix = "k") =>
        Object.fromEntries(Array.from({ length: count }, (_, i) => [`${prefix}${i}`, i]));

      async function endUserHolding(metadata: Record<string, unknown>) {
        const id = prefixedId("eu");
        await db
          .insert(endUsers)
          .values({ id, orgId: ctx.orgId, spaceId: ctx.defaultSpaceId, metadata });
        const patch = (body: unknown) =>
          app.request(`/api/end-users/${id}`, {
            method: "PATCH",
            headers: { ...apiKeyHeaders(), "Content-Type": "application/json" },
            body: JSON.stringify({ metadata: body }),
          });
        const stored = async () =>
          (await db.select().from(endUsers).where(eq(endUsers.id, id)))[0]!.metadata;
        return { patch, stored };
      }

      it("merges the keys sent and removes those sent as null", async () => {
        const { patch, stored } = await endUserHolding({ plan: "pro", seats: 3, note: null });
        const res = await patch({ plan: null, beta: true });
        expect(res.status).toBe(200);
        expect(((await res.json()) as any).metadata).toEqual({ seats: 3, note: null, beta: true });
        expect(await stored()).toEqual({ seats: 3, note: null, beta: true });
      });

      it("refuses a patch whose merged result holds more than 50 keys", async () => {
        const { patch, stored } = await endUserHolding(keys(50));
        const res = await patch({ extra: 1 });
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({
          code: "validation_failed",
          errors: [{ field: "metadata", code: "invalid_value" }],
        });
        expect(await stored()).toEqual(keys(50));
      });

      it("lets a row already above 50 keys shrink or keep its size, never grow", async () => {
        const { k0: _removed, ...rest } = keys(60);
        const { patch, stored } = await endUserHolding(keys(60));
        expect((await patch({ k1: "changed" })).status).toBe(200);
        expect((await patch({ k0: null })).status).toBe(200);
        expect(await stored()).toEqual({ ...rest, k1: "changed" });

        expect((await patch({ extra: 1 })).status).toBe(400);
        expect(await stored()).toEqual({ ...rest, k1: "changed" });
      });

      it("accepts a patch replacing all 50 keys at once", async () => {
        const { patch, stored } = await endUserHolding(keys(50));
        const removals = Object.fromEntries(Object.keys(keys(50)).map((key) => [key, null]));
        expect((await patch({ ...removals, ...keys(50, "n") })).status).toBe(200);
        expect(await stored()).toEqual(keys(50, "n"));
      });

      it("keeps both of two concurrent patches", async () => {
        const { patch, stored } = await endUserHolding({});
        const answers = await Promise.all([patch({ a: 1 }), patch({ b: 2 }), patch({ c: 3 })]);
        expect(answers.map((r) => r.status)).toEqual([200, 200, 200]);
        expect(await stored()).toEqual({ a: 1, b: 2, c: 3 });
      });
    });
  });

  describe("a value another end-user of the space holds", () => {
    const held = { email: "held@example.com", externalId: "ext-held" };
    const send = (method: "POST" | "PATCH", path: string, body: unknown) =>
      app.request(`/api/end-users${path}`, {
        method,
        headers: { ...apiKeyHeaders(), "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

    beforeEach(async () => {
      expect((await send("POST", "", held)).status).toBe(201);
    });

    it.each([
      { field: "email", code: "email_taken" },
      { field: "externalId", code: "external_id_taken" },
    ] as const)("refuses a duplicate $field with 409 $code", async ({ field, code }) => {
      const body = { [field]: held[field] };
      const created = await send("POST", "", body);
      expect(created.status).toBe(409);
      expect(await created.json()).toMatchObject({ code, param: field });

      const other = (await (await send("POST", "", { name: "Other" })).json()) as { id: string };
      const updated = await send("PATCH", `/${other.id}`, body);
      expect(updated.status).toBe(409);
      expect(await updated.json()).toMatchObject({ code, param: field });
    });

    it("accepts the holder's own values", async () => {
      const [holder] = await db.select().from(endUsers).where(eq(endUsers.email, held.email));
      expect((await send("PATCH", `/${holder!.id}`, held)).status).toBe(200);
    });
  });

  describe("DELETE /api/end-users/:id", () => {
    it("deletes an end-user and returns 204", async () => {
      const createRes = await app.request("/api/end-users", {
        method: "POST",
        headers: { ...apiKeyHeaders(), "Content-Type": "application/json" },
        body: JSON.stringify({ name: "To Delete" }),
      });
      const created = (await createRes.json()) as any;

      const res = await app.request(`/api/end-users/${created.id}`, {
        method: "DELETE",
        headers: apiKeyHeaders(),
      });

      expect(res.status).toBe(204);

      // Verify it is gone from the list
      const listRes = await app.request("/api/end-users", {
        headers: apiKeyHeaders(),
      });
      const listBody = (await listRes.json()) as any;
      const found = listBody.data.find((u: { id: string }) => u.id === created.id);
      expect(found).toBeUndefined();
    });
  });
});
