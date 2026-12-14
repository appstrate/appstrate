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

  /** A run frame: its id, space and actor, and its org when not the caller's. */
  type Fired = [id: string, spaceId: string, actor: Record<string, string | null>, orgId?: string];

  function fireRun(...[id, spaceId, actor, orgId = ctx.orgId]: Fired): Promise<void> {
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
    expect(res.headers.get("X-View-As-Active")).toBe(query.includes("view_as") ? "1" : null);
    await wait();
    return res;
  }

  /** Fire `fired`, then a sentinel; the run ids the stream delivered. */
  async function deliveredRuns(
    caller: TestContext,
    fired: Fired[],
    query = "",
  ): Promise<unknown[]> {
    const res = await openFor(caller, query);
    for (const frame of fired) await fireRun(...frame);
    const stop = await sentinel(caller);
    const { frames } = await readFrames(res.body!, (f) => f.data.id === stop);
    expect(runIds(frames).at(-1)).toBe(stop);
    return runIds(frames).slice(0, -1);
  }

  const personalOf = async (userId: string) =>
    (await seedSpace({ orgId: ctx.orgId, ownerUserId: userId, visibility: "private" })).id;
  const fireChat = (session_id: string, user_id: string) =>
    pgNotify("chat_session_update", { session_id, org_id: ctx.orgId, user_id });
  const viewAs = (persona: string) => `&view_as=${encodeURIComponent(persona)}`;

  // ── 1. frame access ───────────────────────────────────────────────────

  describe("frame access", () => {
    it("delivers a run frame by the grant of its own space alone, never a union", async () => {
      const other = await createTestContext({ orgSlug: "orgstream-other" });
      await addOrgMember(other.orgId, member.user.id, "owner");
      const own = { user_id: member.user.id };
      const owners = { user_id: ctx.user.id };
      const table: Array<[Fired, boolean]> = [
        // `supervised`: `builder`, so `runs:read-all`: another actor's run, an end-user's.
        [["sup-other", supervised, owners], true],
        [["sup-end-user", supervised, { end_user_id: "eu_sup" }], true],
        // The default space: `operator`, so `runs:read` alone: the caller's own runs (the sentinel).
        [["default-other", ctx.defaultSpaceId, owners], false],
        [["default-end-user", ctx.defaultSpaceId, { end_user_id: "eu_default" }], false],
        // `foreign`: no role, the caller's own run included.
        [["foreign-own", foreign, own], false],
        [["foreign-other", foreign, owners], false],
        // The caller's personal space, never another member's.
        [["own-personal", await personalOf(member.user.id), own], true],
        [["owner-personal", await personalOf(ctx.user.id), owners], false],
        [["other-org", other.defaultSpaceId, own, other.orgId], false],
      ];
      const delivered = await deliveredRuns(
        member,
        table.map(([frame]) => frame),
      );
      expect(delivered).toEqual(table.filter(([, reads]) => reads).map(([[id]]) => id));
    });

    it("delivers the caller's own chat session frames alone, narrowed to the requested channel", async () => {
      // Another stream takes `run_update`, so the frame below is fanned out, not skipped as unwanted.
      const watcher = await openFor(ctx);
      const res = await openFor(member, "&channels=chat_session_update");
      await fireRun("r-unrequested", ctx.defaultSpaceId, { user_id: member.user.id });
      await fireChat("chs-other", ctx.user.id);
      await fireChat("chs-own", member.user.id);
      const { frames } = await readFrames(res.body!, (f) => f.data.sessionId === "chs-own");
      expect(frames).toEqual([
        {
          event: "chat_session_update",
          data: { sessionId: "chs-own", orgId: ctx.orgId, userId: member.user.id },
        },
      ]);
      await watcher.body!.cancel();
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
      await fireChat("chs-guest", guest.user.id);
      await fireRun("r-guest", supervised, { user_id: guest.user.id });
      const { frames } = await readFrames(res.body!, (f) => f.data.id === "r-guest");
      expect(frames.map((f) => f.event)).toEqual(["run_update"]);
    });

    it("applies the persona's grants under a role preview, never the previewer's personal space", async () => {
      const fired: Fired[] = [
        ["preview-personal", await personalOf(ctx.user.id), { user_id: ctx.user.id }],
        ["preview-sup", supervised, { user_id: member.user.id }],
        ["preview-foreign", foreign, { user_id: ctx.user.id }],
        ["preview-default-other", ctx.defaultSpaceId, { user_id: member.user.id }],
      ];
      // An org `member`: the open default space as `operator` (own runs), no closed space.
      expect(await deliveredRuns(ctx, fired, viewAs("org_role=member"))).toEqual([]);
      const builder = `org_role=member; space=${supervised}; role=preset:builder`;
      expect(await deliveredRuns(ctx, fired, viewAs(builder))).toEqual(["preview-sup"]);
    });
  });

  // ── 2. parity with the HTTP list ──────────────────────────────────────

  describe("parity with GET /api/orgs/{orgId}/runs", () => {
    it("delivers exactly the runs the list returns, for each caller", async () => {
      const memberPersonal = await personalOf(member.user.id);
      const ownerPersonal = await personalOf(ctx.user.id);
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

        const streamed = await deliveredRuns(
          caller,
          seeded.map((run): Fired => [
            run.id,
            run.spaceId,
            { user_id: run.userId, end_user_id: run.eu },
          ]),
        );
        expect([...(streamed as string[])].sort()).toEqual(listed);
        // Not vacuous: every caller reads some runs and misses others.
        expect(listed.length).toBeGreaterThan(0);
        expect(listed.length).toBeLessThan(seeded.length);
      }
    });
  });

  // ── 3. auth and channels ──────────────────────────────────────────────

  describe("auth and channels", () => {
    it("refuses every credential but a member's session cookie, and a refused preview", async () => {
      const { rawKey: key } = await seedApiKey({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        createdBy: ctx.user.id,
        scopes: ["runs:read"],
      });
      const [name, value] = internalDispatchHeader();
      const stranger = await createTestUser();
      const bare = (query: string, headers: Record<string, string> = {}) =>
        app.request(`/api/realtime/org${query}`, { headers });
      const refusals: Array<[string, () => Response | Promise<Response>, number, string?]> = [
        ["?token=", () => bare(`?orgId=${ctx.orgId}&token=${key}`), 401],
        ["?token= + cookie", () => orgStream(ctx, `&token=${key}`), 401],
        ["bearer + cookie", () => orgStream(ctx, "", { Authorization: `Bearer ${key}` }), 401],
        ["MCP internal dispatch", () => orgStream(ctx, "", { [name]: value }), 401],
        ["no session", () => bare(`?orgId=${ctx.orgId}`), 401],
        ["non-member", () => orgStream({ ...ctx, cookie: stranger.cookie }), 401],
        ["no orgId", () => bare("", { Cookie: ctx.cookie }), 401],
        [
          "X-View-As",
          () => orgStream(ctx, "", { "X-View-As": "org_role=member" }),
          400,
          "invalid_view_as",
        ],
        [
          "non-admin preview",
          () => orgStream(member, viewAs("org_role=guest")),
          403,
          "view_as_forbidden",
        ],
        ["channels never carried", () => orgStream(member, "&channels=run_log,run_metric"), 403],
      ];
      for (const [what, request, status, code] of refusals) {
        const res = await request();
        const refusal = code && ((await res.json()) as { code: string }).code;
        expect([what, res.status, refusal]).toEqual([what, status, code]);
      }
    });

    it("never carries run_log or run_metric, even requested", async () => {
      const res = await openFor(member, "&channels=run_update,run_log,run_metric");
      const own = { org_id: ctx.orgId, space_id: ctx.defaultSpaceId, user_id: member.user.id };
      await pgNotify("run_log_insert", { ...own, run_id: "r-log", level: "info", message: "x" });
      await pgNotify("run_metric", { ...own, run_id: "r-log", package_id: agentId });
      const stop = await sentinel(member);
      const { frames } = await readFrames(res.body!, (f) => f.data.id === stop);
      expect(frames.map((f) => f.event)).toEqual(["run_update"]);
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
    const memberRow = () =>
      and(eq(organizationMembers.orgId, ctx.orgId), eq(organizationMembers.userId, member.user.id));

    const grantChanges: Array<[string, () => Promise<unknown>]> = [
      [
        "the caller is removed from a space",
        () =>
          db
            .delete(spaceMembers)
            .where(
              and(eq(spaceMembers.spaceId, supervised), eq(spaceMembers.userId, member.user.id)),
            ),
      ],
      [
        "the caller's organization role changes",
        () => db.update(organizationMembers).set({ role: "guest" }).where(memberRow()),
      ],
      [
        "the caller is removed from the organization",
        () => db.delete(organizationMembers).where(memberRow()),
      ],
      ["a space is deleted", () => db.delete(spaces).where(eq(spaces.id, foreign))],
      [
        "a space's visibility changes",
        () => db.update(spaces).set({ visibility: "open" }).where(eq(spaces.id, foreign)),
      ],
      [
        "a space's default role changes",
        () =>
          db.update(spaces).set({ defaultRole: "viewer" }).where(eq(spaces.id, ctx.defaultSpaceId)),
      ],
      [
        "a custom role's permissions change",
        async () => {
          // Creating a role moves nobody: only its update is announced.
          const role = await seedSpaceRole({ orgId: ctx.orgId, permissions: ["runs:read"] });
          await db
            .update(spaceRoles)
            .set({ permissions: ["runs:read", "runs:read-all"] })
            .where(eq(spaceRoles.id, role.id));
        },
      ],
      [
        "the personal-space default role changes",
        () =>
          db
            .update(organizations)
            .set({ personalSpacePresetRole: "viewer" })
            .where(eq(organizations.id, ctx.orgId)),
      ],
    ];
    for (const [what, change] of grantChanges) {
      it(`ends when ${what}`, async () => {
        const res = await settledStream(member);
        await change();
        expect(await ends(res)).toBe(true);
      });
    }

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
