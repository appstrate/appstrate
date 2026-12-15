// SPDX-License-Identifier: Apache-2.0

/**
 * How long a realtime stream lives, whatever its kind (space, change feed):
 *
 *   1. reconnection — the first frame tells the client how long to wait (`retry:`, jittered).
 *   2. authority — a stream ends when the access it was opened with may have changed: a space
 *      membership removed, the API key or the session it was opened with revoked, the key expired.
 *   3. the `credential_revoked` trigger — what it announces, and what it does not.
 *   4. the per-principal cap — one stream too many is a 429 with `Retry-After`.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import { createNotifyTriggers } from "@appstrate/db/notify";
import { listenClient } from "@appstrate/db/client";
import { apiKeys, session, spaceMembers } from "@appstrate/db/schema";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { createTestContext, memberContext, type TestContext } from "../../helpers/auth.ts";
import { seedApiKey, seedSpace, seedSpaceMember } from "../../helpers/seed.ts";
import { collectSSEEvents } from "../../helpers/sse.ts";
import { dropNotifyTriggers } from "../../helpers/notify-triggers.ts";
import { initRealtime } from "../../../src/services/realtime.ts";
import { MAX_STREAMS_PER_PRINCIPAL, RECONNECT_RETRY_MS } from "../../../src/lib/realtime-limits.ts";

const app = getTestApp();
const wait = (ms = 150) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Resolves `true` once the stream ends, `false` when it is still open at the timeout. */
const ends = (res: Response, timeoutMs = 3000) =>
  collectSSEEvents(res.body!, Infinity, { timeoutMs }).then(
    () => true,
    () => false,
  );

async function spaceStream(
  caller: TestContext,
  spaceId = caller.defaultSpaceId,
): Promise<Response> {
  return app.request(`/api/realtime/runs?orgId=${caller.orgId}&spaceId=${spaceId}`, {
    headers: { Cookie: caller.cookie, Accept: "text/event-stream" },
  });
}

async function keyStream(rawKey: string): Promise<Response> {
  return app.request(`/api/realtime/runs?token=${rawKey}`);
}

async function changeFeed(caller: TestContext): Promise<Response> {
  return app.request("/api/realtime/changes", {
    headers: { Cookie: caller.cookie, Accept: "text/event-stream" },
  });
}

describe("realtime stream lifetime", () => {
  let ctx: TestContext;

  beforeAll(async () => {
    await initRealtime();
    await createNotifyTriggers(db);
  });

  afterAll(async () => {
    await dropNotifyTriggers();
  });

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "lifetime" });
    // The fixture's own NOTIFYs must not end the streams under test.
    await wait(300);
  });

  describe("reconnection", () => {
    it("sends a jittered retry: with the first frame", async () => {
      const res = await spaceStream(ctx);
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let text = "";
      while (!text.includes("\n\n")) {
        const { value, done } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
      await reader.cancel();
      const first = text.slice(0, text.indexOf("\n\n"));
      expect(first).toContain("event: ping");
      const retry = Number(/^retry: (\d+)$/m.exec(first)?.[1]);
      expect(retry).toBeGreaterThanOrEqual(RECONNECT_RETRY_MS.min);
      expect(retry).toBeLessThan(RECONNECT_RETRY_MS.max);
    });
  });

  describe("authority", () => {
    it("ends a member's space stream when they are removed from that closed space", async () => {
      const member = await memberContext(ctx, "member");
      const closed = (await seedSpace({ orgId: ctx.orgId, name: "Closed", visibility: "closed" }))
        .id;
      await seedSpaceMember({ spaceId: closed, userId: member.user.id, presetRole: "operator" });
      await wait(300);
      const res = await spaceStream(member, closed);
      expect(res.status).toBe(200);
      await wait();

      await db
        .delete(spaceMembers)
        .where(and(eq(spaceMembers.spaceId, closed), eq(spaceMembers.userId, member.user.id)));
      expect(await ends(res)).toBe(true);
      // The reconnection is refused: the space is no longer theirs.
      expect((await spaceStream(member, closed)).status).toBe(403);
    });

    it("keeps a space stream open across another member's removal", async () => {
      const member = await memberContext(ctx, "member");
      const other = await memberContext(ctx, "member");
      const closed = (await seedSpace({ orgId: ctx.orgId, name: "Closed", visibility: "closed" }))
        .id;
      await seedSpaceMember({ spaceId: closed, userId: member.user.id, presetRole: "operator" });
      await seedSpaceMember({ spaceId: closed, userId: other.user.id, presetRole: "operator" });
      await wait(300);
      const res = await spaceStream(member, closed);
      await wait();

      await db
        .delete(spaceMembers)
        .where(and(eq(spaceMembers.spaceId, closed), eq(spaceMembers.userId, other.user.id)));
      expect(await ends(res, 800)).toBe(false);
    });

    for (const [what, revoke] of [
      [
        "revoked",
        (id: string) => db.update(apiKeys).set({ revokedAt: new Date() }).where(eq(apiKeys.id, id)),
      ],
      ["deleted", (id: string) => db.delete(apiKeys).where(eq(apiKeys.id, id))],
    ] as const) {
      it(`ends the stream of an API key once it is ${what}`, async () => {
        const key = await seedApiKey({
          orgId: ctx.orgId,
          spaceId: ctx.defaultSpaceId,
          createdBy: ctx.user.id,
          scopes: ["runs:read"],
        });
        const other = await seedApiKey({
          orgId: ctx.orgId,
          spaceId: ctx.defaultSpaceId,
          createdBy: ctx.user.id,
          scopes: ["runs:read"],
        });
        await wait(300);
        const res = await keyStream(key.rawKey);
        const untouched = await keyStream(other.rawKey);
        expect([res.status, untouched.status]).toEqual([200, 200]);
        await wait();

        await revoke(key.id);
        expect(await ends(res)).toBe(true);
        expect(await ends(untouched, 500)).toBe(false);
        expect((await keyStream(key.rawKey)).status).toBe(401);
      });
    }

    it("ends the stream of an API key when the key expires", async () => {
      const key = await seedApiKey({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        createdBy: ctx.user.id,
        scopes: ["runs:read"],
        expiresAt: new Date(Date.now() + 1000),
      });
      const res = await keyStream(key.rawKey);
      expect(res.status).toBe(200);
      expect(await ends(res, 3000)).toBe(true);
    });

    it("ends the change feed and the space stream of a session that signs out", async () => {
      const feed = await changeFeed(ctx);
      const runs = await spaceStream(ctx);
      expect([feed.status, runs.status]).toEqual([200, 200]);
      await wait();

      await db.delete(session).where(eq(session.userId, ctx.user.id));
      expect(await ends(feed)).toBe(true);
      expect(await ends(runs)).toBe(true);
      expect((await changeFeed(ctx)).status).toBe(401);
    });
  });

  describe("the credential_revoked trigger", () => {
    const frames: Array<{ kind: string; ids: string[] }> = [];

    beforeAll(async () => {
      await listenClient.listen("credential_revoked", (raw) => {
        try {
          frames.push(JSON.parse(raw));
        } catch {
          // not a trigger payload
        }
      });
    });

    const settle = async () => {
      await wait();
      const seen = [...frames];
      frames.length = 0;
      return seen;
    };

    it("announces a key revoked or deleted, once, and a deleted session", async () => {
      const key = await seedApiKey({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        createdBy: ctx.user.id,
      });
      await settle();

      await db.update(apiKeys).set({ name: "renamed" }).where(eq(apiKeys.id, key.id));
      expect(await settle()).toEqual([]);

      // What every API-key request writes (`validateApiKey`): the trigger does not even run.
      await db.update(apiKeys).set({ lastUsedAt: new Date() }).where(eq(apiKeys.id, key.id));
      expect(await settle()).toEqual([]);

      await db.update(apiKeys).set({ revokedAt: new Date() }).where(eq(apiKeys.id, key.id));
      expect(await settle()).toEqual([{ kind: "api_key", ids: [key.id] }]);

      // Already revoked: nothing moved.
      await db.update(apiKeys).set({ revokedAt: new Date() }).where(eq(apiKeys.id, key.id));
      expect(await settle()).toEqual([]);

      await db.delete(apiKeys).where(eq(apiKeys.id, key.id));
      expect(await settle()).toEqual([{ kind: "api_key", ids: [key.id] }]);

      const [row] = await db
        .select({ id: session.id })
        .from(session)
        .where(eq(session.userId, ctx.user.id));
      await db.delete(session).where(eq(session.id, row!.id));
      expect(await settle()).toEqual([{ kind: "session", ids: [row!.id] }]);
    });

    it("watches api_keys updates on revoked_at alone, row by row: last_used_at never fires it", async () => {
      const result = await db.execute(sql`
        SELECT t.tgname AS name, (t.tgtype & 1) = 1 AS row_level,
          coalesce((SELECT string_agg(a.attname, ',') FROM pg_attribute a
            WHERE a.attrelid = t.tgrelid AND a.attnum = ANY (t.tgattr)), '') AS columns
        FROM pg_trigger t
        WHERE t.tgrelid = 'api_keys'::regclass AND t.tgname LIKE '%credential_revoked%'
        ORDER BY t.tgname`);
      // `db.execute` yields `{ rows }` on PGlite and a bare array on postgres.js.
      expect((result as { rows?: unknown[] }).rows ?? result).toEqual([
        { name: "api_keys_credential_revoked_delete", row_level: false, columns: "" },
        { name: "api_keys_credential_revoked_revoke", row_level: true, columns: "revoked_at" },
      ]);
    });

    it("announces each key a statement revokes, and none it leaves revoked", async () => {
      const seed = () =>
        seedApiKey({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId, createdBy: ctx.user.id });
      const [a, b, already] = [await seed(), await seed(), await seed()];
      await db.update(apiKeys).set({ revokedAt: new Date() }).where(eq(apiKeys.id, already.id));
      await settle();

      await db.update(apiKeys).set({ revokedAt: new Date() }).where(eq(apiKeys.orgId, ctx.orgId));
      const seen = await settle();
      expect(seen.map((frame) => frame.kind)).toEqual(["api_key", "api_key"]);
      expect(seen.flatMap((frame) => frame.ids).sort()).toEqual([a.id, b.id].sort());
    });
  });

  describe("per-principal cap", () => {
    it(`refuses the stream past ${MAX_STREAMS_PER_PRINCIPAL} with 429 and Retry-After, and frees a slot on close`, async () => {
      const open: Response[] = [];
      // Every kind counts: the change feed and the space streams together.
      open.push(await changeFeed(ctx));
      while (open.length < MAX_STREAMS_PER_PRINCIPAL) open.push(await spaceStream(ctx));
      expect(open.every((res) => res.status === 200)).toBe(true);

      const refused = await spaceStream(ctx);
      expect(refused.status).toBe(429);
      expect(refused.headers.get("Retry-After")).toBe("30");
      const problem = (await refused.json()) as { code: string; retry_after: number };
      expect([problem.code, problem.retry_after]).toEqual(["too_many_streams", 30]);
      expect((await changeFeed(ctx)).status).toBe(429);

      // Another user is counted apart.
      const member = await memberContext(ctx, "member");
      const theirs = await changeFeed(member);
      expect(theirs.status).toBe(200);
      await theirs.body!.cancel();

      await open.pop()!.body!.cancel();
      await wait();
      const again = await spaceStream(ctx);
      expect(again.status).toBe(200);
      open.push(again);
      for (const res of open) await res.body!.cancel();
    });
  });
});
