// SPDX-License-Identifier: Apache-2.0

/**
 * The organization stream, `GET /api/realtime/org` (#2656): the `run_update` and
 * `chat_session_update` frames of every space of one org the caller reads.
 *
 *   1. frame access — each frame judged by the grant of its own space, never a union.
 *   2. parity — the runs delivered are the runs `GET /api/orgs/{orgId}/runs` lists.
 *   3. auth and channels — session cookie only, `view_as` as on the space streams.
 *   4. authorization changes — the `authz_change` / `membership_change` triggers end the stream.
 *
 * Frames are fired with `pg_notify`. Negative cases close with a sentinel frame the caller does
 * read: frames reach a stream in NOTIFY order, so what precedes the sentinel and did not arrive
 * was dropped, not delayed.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { and, eq } from "drizzle-orm";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import {
  addOrgMember,
  createTestContext,
  createTestUser,
  memberContext,
  orgOnlyHeaders,
  type TestContext,
} from "../../helpers/auth.ts";
import {
  seedAgent,
  seedApiKey,
  seedEndUser,
  seedRun,
  seedSpace,
  seedSpaceMember,
  seedSpaceRole,
} from "../../helpers/seed.ts";
import { pgNotify } from "../../helpers/sse.ts";
import { dropNotifyTriggers } from "../../helpers/notify-triggers.ts";
import { createNotifyTriggers } from "@appstrate/db/notify";
import { listenClient } from "@appstrate/db/client";
import {
  organizations,
  organizationMembers,
  spaceMembers,
  spaceRoles,
  spaces,
} from "@appstrate/db/schema";
import { initRealtime } from "../../../src/services/realtime.ts";
import { internalDispatchHeader } from "../../../src/lib/internal-dispatch.ts";

const app = getTestApp();
const wait = (ms = 150) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface Frame {
  event: string;
  data: Record<string, unknown>;
}

async function orgStream(
  caller: TestContext,
  query = "",
  headers: Record<string, string> = {},
): Promise<Response> {
  return await app.request(`/api/realtime/org?orgId=${caller.orgId}${query}`, {
    headers: { Cookie: caller.cookie, Accept: "text/event-stream", ...headers },
  });
}

/** Read frames (pings skipped) until `stop` matches one, the stream ends, or the timeout. */
async function readFrames(
  body: ReadableStream<Uint8Array>,
  stop: (frame: Frame) => boolean,
  timeoutMs = 3000,
): Promise<{ frames: Frame[]; ended: boolean }> {
  const frames: Frame[] = [];
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let ended = false;
  const read = async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        ended = true;
        return;
      }
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split("\n\n");
      buffer = blocks.pop()!;
      for (const block of blocks) {
        const event = /^event: (.*)$/m.exec(block)?.[1];
        if (!event || event === "ping") continue;
        const data = /^data: (.*)$/m.exec(block)?.[1] ?? "{}";
        const frame = { event, data: JSON.parse(data) as Record<string, unknown> };
        frames.push(frame);
        if (stop(frame)) return;
      }
    }
  };
  await Promise.race([read(), wait(timeoutMs)]);
  // Read before cancelling: the cancel itself settles a pending read as done.
  const result = { frames: [...frames], ended };
  await reader.cancel().catch(() => {});
  return result;
}

const runIds = (frames: Frame[]) =>
  frames.filter((f) => f.event === "run_update").map((f) => f.data.id);

describe("GET /api/realtime/org", () => {
  let ctx: TestContext;
  let member: TestContext;
  let agentId: string;
  /** Closed; the member is a `builder` there (`runs:read-all`). */
  let supervised: string;
  /** Closed; the member holds no role there. */
  let foreign: string;

  beforeAll(async () => {
    await initRealtime();
  });

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "orgstream" });
    // An org member reaches the open default space as its default role, `operator`: `runs:read`.
    member = await memberContext(ctx, "member");
    agentId = (await seedAgent({ orgId: ctx.orgId })).id;
    supervised = (await seedSpace({ orgId: ctx.orgId, name: "Supervised", visibility: "closed" }))
      .id;
    await seedSpaceMember({ spaceId: supervised, userId: member.user.id, presetRole: "builder" });
    foreign = (await seedSpace({ orgId: ctx.orgId, name: "Foreign", visibility: "closed" })).id;
  });

  function fireRun(
    id: string,
    spaceId: string,
    actor: { user_id?: string | null; end_user_id?: string | null },
    orgId = ctx.orgId,
  ): Promise<void> {
    return pgNotify("run_update", {
      id,
      org_id: orgId,
      space_id: spaceId,
      package_id: agentId,
      status: "running",
      user_id: null,
      end_user_id: null,
      ...actor,
    });
  }

  /** A frame `caller` reads (their own run in the default space) that ends a read. */
  async function sentinel(caller: TestContext): Promise<string> {
    const id = `sentinel-${crypto.randomUUID()}`;
    await fireRun(id, ctx.defaultSpaceId, { user_id: caller.user.id });
    return id;
  }

  async function openFor(caller: TestContext, query = ""): Promise<Response> {
    const res = await orgStream(caller, query);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    await wait();
    return res;
  }

  /** Fire `frames`, then a sentinel; the run ids the stream delivered. */
  async function deliveredRuns(
    caller: TestContext,
    fire: () => Promise<void>,
    query = "",
  ): Promise<unknown[]> {
    const res = await openFor(caller, query);
    await fire();
    const stop = await sentinel(caller);
    const { frames } = await readFrames(res.body!, (f) => f.data.id === stop);
    expect(runIds(frames).at(-1)).toBe(stop);
    return runIds(frames).slice(0, -1);
  }

  // ── 1. frame access ───────────────────────────────────────────────────

  describe("frame access", () => {
    it("delivers another actor's run of a second space where the caller reads every run", async () => {
      expect(
        await deliveredRuns(member, () => fireRun("r-sup", supervised, { user_id: ctx.user.id })),
      ).toEqual(["r-sup"]);
    });

    it("never delivers a run of a space the caller holds no role in, its own included", async () => {
      expect(
        await deliveredRuns(member, async () => {
          await fireRun("r-foreign-other", foreign, { user_id: ctx.user.id });
          await fireRun("r-foreign-own", foreign, { user_id: member.user.id });
        }),
      ).toEqual([]);
    });

    it("delivers another actor's run only where the caller holds runs:read-all", async () => {
      expect(
        await deliveredRuns(member, async () => {
          await fireRun("r-default-other", ctx.defaultSpaceId, { user_id: ctx.user.id });
          await fireRun("r-sup-other", supervised, { user_id: ctx.user.id });
        }),
      ).toEqual(["r-sup-other"]);
    });

    it("delivers an end-user's run only where the caller holds runs:read-all", async () => {
      expect(
        await deliveredRuns(member, async () => {
          await fireRun("r-eu-default", ctx.defaultSpaceId, { end_user_id: "eu_default" });
          await fireRun("r-eu-sup", supervised, { end_user_id: "eu_sup" });
        }),
      ).toEqual(["r-eu-sup"]);
    });

    it("never delivers a frame of another organization", async () => {
      const other = await createTestContext({ orgSlug: "orgstream-other" });
      await addOrgMember(other.orgId, member.user.id, "owner");
      expect(
        await deliveredRuns(member, () =>
          fireRun("r-other-org", other.defaultSpaceId, { user_id: member.user.id }, other.orgId),
        ),
      ).toEqual([]);
    });

    it("never reads another member's personal space; reads the caller's own", async () => {
      const ownerPersonal = (
        await seedSpace({
          orgId: ctx.orgId,
          name: "Mon espace",
          ownerUserId: ctx.user.id,
          visibility: "private",
        })
      ).id;
      const memberPersonal = (
        await seedSpace({
          orgId: ctx.orgId,
          name: "Mon espace",
          ownerUserId: member.user.id,
          visibility: "private",
        })
      ).id;
      expect(
        await deliveredRuns(ctx, async () => {
          await fireRun("r-member-personal", memberPersonal, { user_id: member.user.id });
          await fireRun("r-owner-personal", ownerPersonal, { user_id: ctx.user.id });
        }),
      ).toEqual(["r-owner-personal"]);
    });

    it("delivers the caller's own chat session frames, never another user's", async () => {
      const res = await openFor(member);
      await pgNotify("chat_session_update", {
        session_id: "chs-other",
        org_id: ctx.orgId,
        user_id: ctx.user.id,
      });
      await pgNotify("chat_session_update", {
        session_id: "chs-own",
        org_id: ctx.orgId,
        user_id: member.user.id,
      });
      const { frames } = await readFrames(res.body!, (f) => f.data.sessionId === "chs-own");
      expect(frames).toEqual([
        {
          event: "chat_session_update",
          data: { sessionId: "chs-own", orgId: ctx.orgId, userId: member.user.id },
        },
      ]);
    });

    it("carries no chat frame for a caller holding chat:read in no space", async () => {
      // A guest reaches no space implicitly; its one role grants runs alone.
      const guest = await memberContext(ctx, "guest");
      const runsOnly = await seedSpaceRole({ orgId: ctx.orgId, permissions: ["runs:read"] });
      await seedSpaceMember({
        spaceId: supervised,
        userId: guest.user.id,
        presetRole: null,
        customRoleId: runsOnly.id,
      });

      const refused = await orgStream(guest, "&channels=chat_session_update");
      expect(refused.status).toBe(403);

      const res = await openFor(guest);
      await pgNotify("chat_session_update", {
        session_id: "chs-guest",
        org_id: ctx.orgId,
        user_id: guest.user.id,
      });
      await fireRun("r-guest", supervised, { user_id: guest.user.id });
      const { frames } = await readFrames(res.body!, (f) => f.data.id === "r-guest");
      expect(frames.map((f) => f.event)).toEqual(["run_update"]);
    });

    it("applies the persona under a role preview, without the previewer's personal space", async () => {
      const ownerPersonal = (
        await seedSpace({
          orgId: ctx.orgId,
          name: "Mon espace",
          ownerUserId: ctx.user.id,
          visibility: "private",
        })
      ).id;
      const res = await orgStream(ctx, `&view_as=${encodeURIComponent("org_role=member")}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("X-View-As-Active")).toBe("1");
      await wait();
      // As an org `member`: the open default space as `operator`, no closed space, no personal one.
      await fireRun("r-preview-personal", ownerPersonal, { user_id: ctx.user.id });
      await fireRun("r-preview-closed", supervised, { user_id: ctx.user.id });
      await fireRun("r-preview-other", ctx.defaultSpaceId, { user_id: member.user.id });
      const stop = await sentinel(ctx);
      const { frames } = await readFrames(res.body!, (f) => f.data.id === stop);
      expect(runIds(frames)).toEqual([stop]);
    });

    it("applies a persona's space role under a role preview", async () => {
      const persona = `org_role=member; space=${supervised}; role=preset:builder`;
      expect(
        await deliveredRuns(
          ctx,
          async () => {
            await fireRun("r-persona-sup", supervised, { user_id: member.user.id });
            await fireRun("r-persona-foreign", foreign, { user_id: ctx.user.id });
          },
          `&view_as=${encodeURIComponent(persona)}`,
        ),
      ).toEqual(["r-persona-sup"]);
    });
  });

  // ── 2. parity with the HTTP list ──────────────────────────────────────

  describe("parity with GET /api/orgs/{orgId}/runs", () => {
    it("delivers exactly the runs the list returns, for each caller", async () => {
      const memberPersonal = (
        await seedSpace({
          orgId: ctx.orgId,
          name: "Mon espace",
          ownerUserId: member.user.id,
          visibility: "private",
        })
      ).id;
      const ownerPersonal = (
        await seedSpace({
          orgId: ctx.orgId,
          name: "Mon espace",
          ownerUserId: ctx.user.id,
          visibility: "private",
        })
      ).id;
      const viewer = await memberContext(ctx, "member");
      await seedSpaceMember({ spaceId: foreign, userId: viewer.user.id, presetRole: "viewer" });
      const endUser = await seedEndUser({ orgId: ctx.orgId, spaceId: supervised });

      const seeded: Array<{
        id: string;
        spaceId: string;
        userId: string | null;
        eu: string | null;
      }> = [];
      for (const spaceId of [ctx.defaultSpaceId, supervised, foreign]) {
        for (const userId of [ctx.user.id, member.user.id, viewer.user.id]) {
          const run = await seedRun({ packageId: agentId, orgId: ctx.orgId, spaceId, userId });
          seeded.push({ id: run.id, spaceId, userId, eu: null });
        }
      }
      for (const [spaceId, userId] of [
        [memberPersonal, member.user.id],
        [ownerPersonal, ctx.user.id],
      ] as const) {
        const run = await seedRun({ packageId: agentId, orgId: ctx.orgId, spaceId, userId });
        seeded.push({ id: run.id, spaceId, userId, eu: null });
      }
      const euRun = await seedRun({
        packageId: agentId,
        orgId: ctx.orgId,
        spaceId: supervised,
        endUserId: endUser.id,
      });
      seeded.push({ id: euRun.id, spaceId: supervised, userId: null, eu: endUser.id });

      for (const caller of [ctx, member, viewer]) {
        const list = await app.request(`/api/orgs/${ctx.orgId}/runs?limit=100`, {
          headers: orgOnlyHeaders(caller),
        });
        expect(list.status).toBe(200);
        const listed = ((await list.json()) as { data: { id: string }[] }).data
          .map((r) => r.id)
          .sort();

        const streamed = await deliveredRuns(caller, async () => {
          for (const run of seeded) {
            await fireRun(run.id, run.spaceId, { user_id: run.userId, end_user_id: run.eu });
          }
        });
        expect([...(streamed as string[])].sort()).toEqual(listed);
        // Not vacuous: every caller reads some runs and misses others.
        expect(listed.length).toBeGreaterThan(0);
        expect(listed.length).toBeLessThan(seeded.length);
      }
    });
  });

  // ── 3. auth and channels ──────────────────────────────────────────────

  describe("auth and channels", () => {
    it("refuses an API key, as a query token or a bearer beside a valid cookie", async () => {
      const key = await seedApiKey({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        createdBy: ctx.user.id,
        scopes: ["runs:read"],
      });
      const viaQuery = await app.request(
        `/api/realtime/org?orgId=${ctx.orgId}&token=${key.rawKey}`,
      );
      expect(viaQuery.status).toBe(401);
      const viaTokenAndCookie = await orgStream(ctx, `&token=${key.rawKey}`);
      expect(viaTokenAndCookie.status).toBe(401);
      const viaBearer = await orgStream(ctx, "", { Authorization: `Bearer ${key.rawKey}` });
      expect(viaBearer.status).toBe(401);
    });

    it("refuses a request the MCP endpoint dispatches internally, cookie included", async () => {
      const [name, value] = internalDispatchHeader();
      const res = await orgStream(ctx, "", { [name]: value });
      expect(res.status).toBe(401);
    });

    it("refuses a missing session and a non-member", async () => {
      const anonymous = await app.request(`/api/realtime/org?orgId=${ctx.orgId}`);
      expect(anonymous.status).toBe(401);
      const stranger = await createTestUser();
      const res = await orgStream({ ...ctx, cookie: stranger.cookie });
      expect(res.status).toBe(401);
      const noOrg = await app.request("/api/realtime/org", { headers: { Cookie: ctx.cookie } });
      expect(noOrg.status).toBe(401);
    });

    it("refuses the X-View-As header, and a preview by a non-admin", async () => {
      const header = await orgStream(ctx, "", { "X-View-As": "org_role=member" });
      expect(header.status).toBe(400);
      expect(((await header.json()) as { code: string }).code).toBe("invalid_view_as");

      const byMember = await orgStream(member, `&view_as=${encodeURIComponent("org_role=guest")}`);
      expect(byMember.status).toBe(403);
      expect(((await byMember.json()) as { code: string }).code).toBe("view_as_forbidden");
    });

    it("never carries run_log or run_metric, even requested", async () => {
      expect((await orgStream(member, "&channels=run_log,run_metric")).status).toBe(403);

      const res = await openFor(member, "&channels=run_update,run_log,run_metric");
      const own = { org_id: ctx.orgId, space_id: ctx.defaultSpaceId, user_id: member.user.id };
      await pgNotify("run_log_insert", { ...own, run_id: "r-log", level: "info", message: "x" });
      await pgNotify("run_metric", { ...own, run_id: "r-log", package_id: agentId });
      const stop = await sentinel(member);
      const { frames } = await readFrames(res.body!, (f) => f.data.id === stop);
      expect(frames.map((f) => f.event)).toEqual(["run_update"]);
    });

    it("narrows to the requested channel", async () => {
      const res = await openFor(member, "&channels=chat_session_update");
      await fireRun("r-unrequested", ctx.defaultSpaceId, { user_id: member.user.id });
      await pgNotify("chat_session_update", {
        session_id: "chs-only",
        org_id: ctx.orgId,
        user_id: member.user.id,
      });
      const { frames } = await readFrames(res.body!, (f) => f.data.sessionId === "chs-only");
      expect(frames.map((f) => f.event)).toEqual(["chat_session_update"]);
    });
  });

  // ── 4. authorization changes end the stream ───────────────────────────

  describe("authorization changes", () => {
    const authz: Array<{ org_id: string; user_ids: string[] | null }> = [];

    beforeAll(async () => {
      await createNotifyTriggers(db);
      // The channel is process-wide: another file's deliberately unreadable payload lands here too.
      await listenClient.listen("authz_change", (raw) => {
        try {
          authz.push(JSON.parse(raw));
        } catch {
          // not a trigger payload
        }
      });
    });

    afterAll(async () => {
      await dropNotifyTriggers();
    });

    /** Open after the fixture's own NOTIFYs landed, so they do not end the stream under test. */
    async function settledStream(caller: TestContext): Promise<Response> {
      await wait(300);
      return openFor(caller);
    }

    const ends = async (res: Response) => (await readFrames(res.body!, () => false, 3000)).ended;

    it("ends when the caller is removed from a space", async () => {
      const res = await settledStream(member);
      await db
        .delete(spaceMembers)
        .where(and(eq(spaceMembers.spaceId, supervised), eq(spaceMembers.userId, member.user.id)));
      expect(await ends(res)).toBe(true);
    });

    it("ends when the caller's organization role changes", async () => {
      const res = await settledStream(member);
      await db
        .update(organizationMembers)
        .set({ role: "guest" })
        .where(
          and(
            eq(organizationMembers.orgId, ctx.orgId),
            eq(organizationMembers.userId, member.user.id),
          ),
        );
      expect(await ends(res)).toBe(true);
    });

    it("ends when the caller is removed from the organization", async () => {
      const res = await settledStream(member);
      await db
        .delete(organizationMembers)
        .where(
          and(
            eq(organizationMembers.orgId, ctx.orgId),
            eq(organizationMembers.userId, member.user.id),
          ),
        );
      expect(await ends(res)).toBe(true);
    });

    it("ends when a space is deleted", async () => {
      const res = await settledStream(member);
      await db.delete(spaces).where(eq(spaces.id, foreign));
      expect(await ends(res)).toBe(true);
    });

    it("ends when the personal-space default role changes", async () => {
      const res = await settledStream(member);
      await db
        .update(organizations)
        .set({ personalSpacePresetRole: "viewer" })
        .where(eq(organizations.id, ctx.orgId));
      expect(await ends(res)).toBe(true);
    });

    it("ends when a space's visibility changes", async () => {
      const res = await settledStream(member);
      await db.update(spaces).set({ visibility: "open" }).where(eq(spaces.id, foreign));
      expect(await ends(res)).toBe(true);
    });

    it("ends when a custom role's permissions change", async () => {
      const role = await seedSpaceRole({ orgId: ctx.orgId, permissions: ["runs:read"] });
      const res = await settledStream(member);
      await db
        .update(spaceRoles)
        .set({ permissions: ["runs:read", "runs:read-all"] })
        .where(eq(spaceRoles.id, role.id));
      expect(await ends(res)).toBe(true);
    });

    it("stays open across another user's membership change and a change moving no grant", async () => {
      const other = await createTestUser();
      await addOrgMember(ctx.orgId, other.id, "member");
      const res = await settledStream(member);
      await seedSpaceMember({ spaceId: supervised, userId: other.id, presetRole: "viewer" });
      await db.update(spaces).set({ name: "Renamed" }).where(eq(spaces.id, foreign));
      await wait();
      const stop = await sentinel(member);
      const { frames, ended } = await readFrames(res.body!, (f) => f.data.id === stop);
      expect(ended).toBe(false);
      expect(runIds(frames)).toEqual([stop]);
    });

    it("announces whose grants a statement may have moved", async () => {
      const other = await createTestUser();
      await addOrgMember(ctx.orgId, other.id, "member");
      await wait();
      const settle = async () => {
        await wait(150);
        const seen = authz.filter((frame) => frame.org_id === ctx.orgId);
        authz.length = 0;
        return seen;
      };
      await settle();

      await seedSpaceMember({ spaceId: foreign, userId: other.id, presetRole: "viewer" });
      expect(await settle()).toEqual([{ org_id: ctx.orgId, user_ids: [other.id] }]);

      await db
        .update(spaceMembers)
        .set({ presetRole: "operator" })
        .where(and(eq(spaceMembers.spaceId, foreign), eq(spaceMembers.userId, other.id)));
      expect(await settle()).toEqual([{ org_id: ctx.orgId, user_ids: [other.id] }]);

      // A personal space concerns its owner; a team space every member.
      await seedSpace({ orgId: ctx.orgId, ownerUserId: other.id, visibility: "private" });
      expect(await settle()).toEqual([{ org_id: ctx.orgId, user_ids: [other.id] }]);
      await seedSpace({ orgId: ctx.orgId, name: "Team" });
      expect(await settle()).toEqual([{ org_id: ctx.orgId, user_ids: null }]);

      // Columns moving no grant emit nothing.
      await db.update(spaces).set({ name: "Renamed" }).where(eq(spaces.id, foreign));
      expect(await settle()).toEqual([]);

      await db
        .update(organizations)
        .set({ personalSpacePresetRole: "viewer" })
        .where(eq(organizations.id, ctx.orgId));
      expect(await settle()).toEqual([{ org_id: ctx.orgId, user_ids: null }]);

      // Deleting a space: its own frame (every member); its memberships' rows are gone with it.
      await db.delete(spaces).where(eq(spaces.id, foreign));
      expect(await settle()).toEqual([{ org_id: ctx.orgId, user_ids: null }]);
    });
  });
});
