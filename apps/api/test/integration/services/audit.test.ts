// SPDX-License-Identifier: Apache-2.0

/**
 * Integration tests for `recordAudit` — the append-only audit log helper.
 *
 * Pins the contract callers depend on:
 *   - rows are written with all provided fields, including JSONB before/after
 *   - rows are scoped to the calling org (FK to organizations)
 *   - the helper is best-effort: a malformed input never throws
 *   - cross-org reads do not leak rows from other orgs
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { db } from "@appstrate/db/client";
import { auditEvents } from "@appstrate/db/schema";
import { and, eq } from "drizzle-orm";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext } from "../../helpers/auth.ts";
import { seedAgent, seedApiKey, seedEndUser, seedRun } from "../../helpers/seed.ts";
import { recordAudit } from "../../../src/services/audit.ts";
import type { AuditPayload } from "@appstrate/core/module";

describe("recordAudit", () => {
  beforeEach(async () => {
    await truncateAll();
  });

  it("inserts a row with every provided field", async () => {
    const ctx = await createTestContext({ orgSlug: "audit-write" });

    await recordAudit({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      actorType: "user",
      actorId: ctx.user.id,
      action: "connection.created",
      resourceType: "connection",
      resourceId: "conn_abc",
      before: null,
      after: { providerId: "gmail", scope: "read" },
      ip: "203.0.113.7",
      userAgent: "test-agent/1.0",
      requestId: "req_42",
    });

    const rows = await db.select().from(auditEvents).where(eq(auditEvents.orgId, ctx.orgId));
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.spaceId).toBe(ctx.defaultSpaceId);
    expect(row.actorType).toBe("user");
    expect(row.actorId).toBe(ctx.user.id);
    expect(row.action).toBe("connection.created");
    expect(row.resourceType).toBe("connection");
    expect(row.resourceId).toBe("conn_abc");
    expect(row.before).toBeNull();
    expect(row.after).toEqual({ providerId: "gmail", scope: "read" });
    expect(row.ip).toBe("203.0.113.7");
    expect(row.userAgent).toBe("test-agent/1.0");
    expect(row.requestId).toBe("req_42");
    expect(row.createdAt).toBeInstanceOf(Date);
  });

  it("round-trips JSONB before/after diffs", async () => {
    const ctx = await createTestContext({ orgSlug: "audit-jsonb" });
    const before = { name: "old", scopes: ["a", "b"], nested: { count: 1 } };
    const after = { name: "new", scopes: ["a", "b", "c"], nested: { count: 2 } };

    await recordAudit({
      orgId: ctx.orgId,
      actorType: "user",
      actorId: ctx.user.id,
      action: "api_key.rotated",
      resourceType: "api_key",
      resourceId: "key_42",
      before,
      after,
    });

    const rows = await db.select().from(auditEvents).where(eq(auditEvents.orgId, ctx.orgId));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.before).toEqual(before);
    expect(rows[0]!.after).toEqual(after);
  });

  it("records an event whose text PostgreSQL cannot store, made storable", async () => {
    const ctx = await createTestContext({ orgSlug: "audit-text" });
    await recordAudit({
      orgId: ctx.orgId,
      actorType: "user",
      actorId: ctx.user.id,
      action: "model.updated",
      resourceType: "model",
      after: { label: "a\uD800b\u0000c" },
    });
    const [row] = await db.select().from(auditEvents).where(eq(auditEvents.orgId, ctx.orgId));
    expect(row!.after).toEqual({ label: "a\uFFFDb\uFFFDc" });
  });

  it("types before/after so a snake_case top-level key does not compile (carve-out 4m)", () => {
    // @ts-expect-error — a raw snake_case body key is not an audit key
    const snake: AuditPayload = { file_id: "fil_1" };
    // @ts-expect-error — nor is an untyped record, which could hide one
    const loose: AuditPayload = {} as Record<string, unknown>;
    // Values are opaque: a wire JSONB field keeps its own interior casing.
    const camel: AuditPayload = { fileId: "fil_1", settings: { wire_key: true } };
    expect([snake, loose, camel]).toHaveLength(3);
  });

  it("defaults optional fields to null when omitted", async () => {
    const ctx = await createTestContext({ orgSlug: "audit-nulls" });

    await recordAudit({
      orgId: ctx.orgId,
      actorType: "system",
      action: "scheduler.fired",
      resourceType: "schedule",
    });

    const rows = await db.select().from(auditEvents).where(eq(auditEvents.orgId, ctx.orgId));
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.spaceId).toBeNull();
    expect(row.actorId).toBeNull();
    expect(row.resourceId).toBeNull();
    expect(row.before).toBeNull();
    expect(row.after).toBeNull();
    expect(row.ip).toBeNull();
    expect(row.userAgent).toBeNull();
    expect(row.requestId).toBeNull();
  });

  it("isolates rows per org — a query scoped to org A never sees org B's rows", async () => {
    const ctxA = await createTestContext({ orgSlug: "audit-a" });
    const ctxB = await createTestContext({ orgSlug: "audit-b" });

    await recordAudit({
      orgId: ctxA.orgId,
      actorType: "user",
      actorId: ctxA.user.id,
      action: "connection.created",
      resourceType: "connection",
      resourceId: "conn_a",
    });
    await recordAudit({
      orgId: ctxB.orgId,
      actorType: "user",
      actorId: ctxB.user.id,
      action: "connection.created",
      resourceType: "connection",
      resourceId: "conn_b",
    });

    const aRows = await db.select().from(auditEvents).where(eq(auditEvents.orgId, ctxA.orgId));
    const bRows = await db.select().from(auditEvents).where(eq(auditEvents.orgId, ctxB.orgId));
    expect(aRows.map((r) => r.resourceId)).toEqual(["conn_a"]);
    expect(bRows.map((r) => r.resourceId)).toEqual(["conn_b"]);
  });

  it("is best-effort: a bad input never throws (caller's mutation is unaffected)", async () => {
    // `org_id` is a uuid column: a malformed one fails the insert, which the helper catches.
    await expect(
      recordAudit({
        orgId: "not-a-uuid",
        actorType: "system",
        action: "x",
        resourceType: "y",
      }),
    ).resolves.toBeUndefined();
  });

  it("records a batch past Postgres's 65,535 bind parameters (12 per row) in full", async () => {
    const ctx = await createTestContext({ orgSlug: "audit-batch" });
    const count = 5_500;
    await recordAudit(
      Array.from({ length: count }, (_, i) => ({
        orgId: ctx.orgId,
        actorType: "system" as const,
        action: "package.space_entered",
        resourceType: "package",
        resourceId: `res_${i}`,
      })),
    );
    const rows = await db
      .select({ id: auditEvents.id })
      .from(auditEvents)
      .where(eq(auditEvents.orgId, ctx.orgId));
    expect(rows).toHaveLength(count);
  });

  it("supports lookups by (resourceType, resourceId) — index-backed query path", async () => {
    const ctx = await createTestContext({ orgSlug: "audit-lookup" });

    for (let i = 0; i < 3; i++) {
      await recordAudit({
        orgId: ctx.orgId,
        actorType: "user",
        actorId: ctx.user.id,
        action: i === 0 ? "api_key.created" : "api_key.used",
        resourceType: "api_key",
        resourceId: "key_lookup",
      });
    }

    const rows = await db
      .select()
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.orgId, ctx.orgId),
          eq(auditEvents.resourceType, "api_key"),
          eq(auditEvents.resourceId, "key_lookup"),
        ),
      );
    expect(rows).toHaveLength(3);
    expect(rows.filter((r) => r.action === "api_key.created")).toHaveLength(1);
    expect(rows.filter((r) => r.action === "api_key.used")).toHaveLength(2);
  });
});

describe("recordAuditFromContext", () => {
  const app = getTestApp();

  beforeEach(async () => {
    await truncateAll();
  });

  it("names the key as the actor, and the end-user it acts for in `after.endUserId`", async () => {
    const ctx = await createTestContext({ orgSlug: "audit-end-user" });
    const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    const packageId = "@audit-end-user/agent";
    await seedAgent({ id: packageId, orgId: ctx.orgId, homeSpaceId: ctx.defaultSpaceId });
    const endUser = await seedEndUser(scope);
    const key = await seedApiKey({
      ...scope,
      createdBy: ctx.user.id,
      scopes: ["runs:read", "runs:cancel"],
    });
    const asKey = { Authorization: `Bearer ${key.rawKey}` };

    const cancelled = async (
      owner: { userId: string } | { endUserId: string },
      headers: Record<string, string>,
    ) => {
      const run = await seedRun({ ...scope, packageId, status: "running", ...owner });
      const res = await app.request(`/api/runs/${run.id}/cancel`, { method: "POST", headers });
      expect(res.status).toBe(200);
      const [event] = await db.select().from(auditEvents).where(eq(auditEvents.resourceId, run.id));
      return event!;
    };

    const forEndUser = await cancelled(
      { endUserId: endUser.id },
      { ...asKey, "Appstrate-User": endUser.id },
    );
    expect(forEndUser).toMatchObject({ actorType: "api_key", actorId: key.id });
    expect(forEndUser.after).toEqual({ status: "cancelled", packageId, endUserId: endUser.id });

    const alone = await cancelled({ userId: ctx.user.id }, asKey);
    expect(alone).toMatchObject({ actorType: "api_key", actorId: key.id });
    expect(alone.after).toEqual({ status: "cancelled", packageId });
  });
});
