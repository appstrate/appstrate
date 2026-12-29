// SPDX-License-Identifier: Apache-2.0

/**
 * The conversations held with runs (`previous_response_id`), as the run lists tell them: one row per
 * conversation (`fold`), the runs of one or of all (`conversation_id`, `in_conversation`), and what a
 * row says of its own (`conversation`). A chat session is another thing (`chat_session_id`).
 */

import { describe, it, expect, beforeEach, spyOn } from "bun:test";
import { eq } from "drizzle-orm";
import { chatSessions, runReads, runs } from "@appstrate/db/schema";
import { mintSessionId } from "@appstrate/shared-types/chat/session-id";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import {
  authHeaders,
  createTestContext,
  memberContext,
  type TestContext,
} from "../../helpers/auth.ts";
import { seedAgent, seedRun, seedSchedule, seedSpace } from "../../helpers/seed.ts";

const app = getTestApp();

type Row = Record<string, unknown> & { id: string };
interface Page {
  data: Row[];
  total: number;
  hasMore: boolean;
}
type RunRow = Partial<typeof runs.$inferInsert>;

const AGENT = "@convruns/agent";
const AGENT_RUNS = `/api/agents/${AGENT}/runs`;

describe("run conversations", () => {
  /** Reads every run of the space. */
  let owner: TestContext;
  /** Holds `runs:read`, not `runs:read-all`. */
  let member: TestContext;
  let minute: number;

  beforeEach(async () => {
    await truncateAll();
    owner = await createTestContext({ orgSlug: "convruns" });
    member = await memberContext(owner, "member", "operator");
    await seedAgent({ id: AGENT, orgId: owner.orgId });
    minute = 0;
  });

  /** A finished run of the member's, a minute after the one before. */
  const seed = async (row: RunRow = {}) =>
    (
      await seedRun({
        packageId: AGENT,
        orgId: owner.orgId,
        spaceId: owner.defaultSpaceId,
        userId: member.user.id,
        status: "success",
        startedAt: new Date(Date.UTC(2026, 11, 1, 10, minute++)),
        ...row,
      })
    ).id;
  /** A run that continues `previous`, in the conversation `opener` opened. */
  const reply = (opener: string, row: RunRow = {}) =>
    seed({ conversationId: opener, previousRunId: opener, ...row });
  /** A sub-run of `parent`, in the tree of `root`. */
  const under = (root: string, parent: string, row: RunRow = {}) =>
    seed({ rootRunId: root, originRunId: parent, ...row });
  const unread = (runId: string, userId = member.user.id) =>
    db.insert(runReads).values({
      runId,
      orgId: owner.orgId,
      spaceId: owner.defaultSpaceId,
      recipientType: "user",
      recipientId: userId,
    });

  async function list(ctx: TestContext, path: string): Promise<Page> {
    const res = await app.request(path, { headers: authHeaders(ctx) });
    expect(res.status).toBe(200);
    return (await res.json()) as Page;
  }
  const idsOf = (page: Page) => page.data.map((row) => row.id);

  /** The same query on the two lists that take every filter. */
  const bothLists = (query: string) => [
    `/api/runs${query}`,
    `/api/orgs/${owner.orgId}/runs${query}`,
  ];

  async function conversationOf(ctx: TestContext, id: string) {
    const res = await app.request(`/api/runs/${id}`, { headers: authHeaders(ctx) });
    expect(res.status).toBe(200);
    return ((await res.json()) as Row).conversation;
  }

  async function pagesOf(ctx: TestContext, path: string, limit: number): Promise<Page[]> {
    const pages: Page[] = [];
    let after = "";
    do {
      const page = await list(ctx, `${path}&limit=${limit}${after}`);
      pages.push(page);
      after = `&startingAfter=${page.data.at(-1)?.id}`;
    } while (pages.at(-1)!.hasMore);
    return pages;
  }

  describe("fold=conversation", () => {
    it("keeps the latest run of each conversation, and every other run", async () => {
      const opener = await seed();
      const alone = await seed();
      await reply(opener);
      const latest = await reply(opener);
      const talk = await seed({ messageField: "request" });
      for (const path of [...bothLists("?fold=conversation"), `${AGENT_RUNS}?fold=conversation`]) {
        const page = await list(owner, path);
        expect(idsOf(page)).toEqual([talk, latest, alone]);
        expect(page.total).toBe(3);
        expect(page.hasMore).toBe(false);
      }
    });

    it("lists one row per run when absent or empty", async () => {
      const opener = await seed();
      const latest = await reply(opener);
      for (const path of [...bothLists(""), ...bothLists("?fold="), AGENT_RUNS]) {
        const page = await list(owner, path);
        expect(idsOf(page)).toEqual([latest, opener]);
        expect(page.total).toBe(2);
      }
    });

    it("folds the branches of a fork into one row", async () => {
      const opener = await seed();
      const left = await reply(opener);
      await reply(opener);
      const latest = await reply(opener, { previousRunId: left });
      expect(idsOf(await list(owner, "/api/runs?fold=conversation"))).toEqual([latest]);
    });

    it("folds a conversation whose opener is deleted", async () => {
      const opener = await seed();
      await reply(opener);
      const latest = await reply(opener);
      await db.delete(runs).where(eq(runs.id, opener));
      const page = await list(owner, "/api/runs?fold=conversation");
      expect(idsOf(page)).toEqual([latest]);
      expect(page.total).toBe(1);
    });

    it("represents a conversation by the latest run the filters keep", async () => {
      const opener = await seed({ status: "failed", error: "quota exhausted" });
      const matching = await reply(opener, { status: "failed", error: "quota exhausted" });
      await reply(opener);
      for (const query of ["status=failed", "q=quota", "status=failed&q=quota"]) {
        for (const path of [
          ...bothLists(`?fold=conversation&${query}`),
          `${AGENT_RUNS}?fold=conversation&${query}`,
        ]) {
          const page = await list(owner, path);
          expect(idsOf(page)).toEqual([matching]);
          expect(page.total).toBe(1);
        }
      }
    });

    it("folds with a filter on the source package", async () => {
      const opener = await seed();
      const latest = await reply(opener);
      for (const [kind, kept] of [
        ["package", [latest]],
        ["inline", []],
      ] as const) {
        const page = await list(owner, `/api/runs?fold=conversation&kind=${kind}`);
        expect(idsOf(page)).toEqual([...kept]);
        expect(page.total).toBe(kept.length);
      }
    });

    it("folds the unread messages of a conversation into its latest unread one", async () => {
      const opener = await seed();
      const second = await reply(opener);
      await reply(opener);
      await unread(opener);
      await unread(second);
      expect(idsOf(await list(member, "/api/runs?fold=conversation&unread=true"))).toEqual([
        second,
      ]);
    });

    it("counts an unread answer once, its conversation named, off the chat list or neither", async () => {
      const named = { orgId: owner.orgId, userId: member.user.id, spaceId: owner.defaultSpaceId };
      const answers: string[] = [];
      for (const name of [null, { title: "Invoices" }, { title: "Reports", unlisted: true }]) {
        const opener = await seed();
        const answer = await reply(opener);
        answers.unshift(answer);
        await unread(answer);
        if (name) {
          await db
            .insert(chatSessions)
            .values({ id: mintSessionId(), exchangeId: opener, ...named, ...name });
        }
        for (const path of bothLists("?limit=1&fold=conversation&unread=true")) {
          const page = await list(member, path);
          expect(page.total).toBe(answers.length);
          expect(idsOf(page)).toEqual([answer]);
        }
      }
    });

    it("folds each level apart when a conversation holds roots and sub-runs", async () => {
      const lead = await seed();
      const child = await under(lead, lead);
      const resumedByParent = await under(lead, lead, { conversationId: child });
      const continued = await reply(child);
      const folded = async (query: string) =>
        idsOf(await list(owner, `/api/runs?fold=conversation${query}`));
      expect(await folded("&level=root")).toEqual([continued, lead]);
      expect(await folded("&level=sub")).toEqual([resumedByParent]);
      expect(await folded("")).toEqual([continued, lead]);
    });

    it("does not hide a caller's run behind a later one they may not read", async () => {
      const opener = await seed();
      const own = await reply(opener);
      const others = await reply(opener, { userId: owner.user.id });
      expect(idsOf(await list(member, "/api/runs?fold=conversation"))).toEqual([own]);
      expect(idsOf(await list(owner, "/api/runs?fold=conversation"))).toEqual([others]);
      expect(idsOf(await list(owner, "/api/runs?fold=conversation&user=me"))).toEqual([others]);
    });

    it("pages through the folded rows, each conversation once", async () => {
      const first = await seed();
      const second = await seed();
      const alone = await seed();
      await reply(first);
      const secondLatest = await reply(second);
      const firstLatest = await reply(first);
      for (const path of [...bothLists("?fold=conversation"), `${AGENT_RUNS}?fold=conversation`]) {
        for (const limit of [1, 2]) {
          const pages = await pagesOf(owner, path, limit);
          expect(pages.flatMap(idsOf)).toEqual([firstLatest, secondLatest, alone]);
          expect(pages.map((page) => page.total)).toEqual(pages.map(() => 3));
          expect(pages).toHaveLength(Math.ceil(3 / limit));
        }
      }
    });

    it("counts the rows it pages, the latest of each conversation, whatever the filters", async () => {
      const inline = "@convruns/inline";
      await seedAgent({ id: inline, orgId: owner.orgId, ephemeral: true });
      const failed = { status: "failed", error: "quota exhausted" } as const;
      const first = await seed(failed);
      const second = await seed({ messageField: "request" });
      await seed(failed);
      const left = await reply(first);
      await reply(first, { ...failed, userId: owner.user.id });
      await under(second, second, { conversationId: first });
      const sub = await under(second, second, failed);
      await reply(second, { packageId: inline });
      await reply(sub, { userId: owner.user.id });
      await reply("run_deleted_opener", { previousRunId: null, ...failed });
      const middle = await reply("run_deleted_opener", { previousRunId: null });
      await reply(first, { previousRunId: left });
      for (const id of [first, second, left, middle]) await unread(id);

      const filters = [
        "",
        "&q=quota",
        "&in_conversation=true",
        "&in_conversation=false",
        `&conversation_id=${first}`,
        `&previous_response_id=${first}`,
        "&level=root",
        "&level=sub",
        "&user=me",
        "&unread=true",
        "&kind=package",
        "&kind=inline",
        "&start_date=2026-12-01T10:04:00Z",
        "&end_date=2026-12-01T10:08:00Z",
      ];
      let folded = 0;
      for (const ctx of [owner, member]) {
        for (const query of filters.flatMap((one) => [one, `${one}&status=failed`])) {
          const every = await list(ctx, `/api/runs?limit=100${query}`);
          const latest = new Map<unknown, string>();
          for (const row of every.data) {
            const key = row.conversation_id ?? row.id;
            if (!latest.has(key)) latest.set(key, row.id);
          }
          const pages = await pagesOf(ctx, `/api/runs?fold=conversation${query}`, 3);
          expect({
            query,
            ids: pages.flatMap(idsOf),
            totals: pages.map((page) => page.total),
          }).toEqual({
            query,
            ids: [...latest.values()],
            totals: pages.map(() => latest.size),
          });
          if (latest.size < every.total) folded++;
        }
      }
      expect(folded).toBeGreaterThan(0);
    });

    it("breaks a tie on the start as the list orders it", async () => {
      const opener = await seed();
      const startedAt = new Date(Date.UTC(2026, 11, 2));
      await reply(opener, { id: "run_tie_a", startedAt });
      await reply(opener, { id: "run_tie_b", startedAt });
      expect(idsOf(await list(owner, "/api/runs"))[0]).toBe("run_tie_b");
      const page = await list(owner, "/api/runs?fold=conversation");
      expect(idsOf(page)).toEqual(["run_tie_b"]);
      expect(page.total).toBe(1);
    });

    it("folds a schedule's history over its own runs", async () => {
      const schedule = await seedSchedule({
        packageId: AGENT,
        orgId: owner.orgId,
        spaceId: owner.defaultSpaceId,
        userId: member.user.id,
      });
      const path = `/api/schedules/${schedule.id}/runs`;
      const opener = await seed({ scheduleId: schedule.id });
      const other = await seed({ scheduleId: schedule.id });
      await reply(opener);
      const page = await list(member, `${path}?fold=conversation`);
      expect(idsOf(page)).toEqual([other, opener]);
      expect(page.data[1]!.conversation).toMatchObject({ total: 2 });
      expect(idsOf(await list(member, `${path}?in_conversation=true`))).toEqual([opener]);
      expect(idsOf(await list(member, `${path}?in_conversation=false`))).toEqual([other]);
      expect(idsOf(await list(member, `${path}?conversation_id=${opener}`))).toEqual([opener]);
    });

    it("folds the conversations of every space of the organization", async () => {
      const space = await seedSpace({ orgId: owner.orgId, name: "Second" });
      const here = await seed();
      const there = await seed({ spaceId: space.id });
      const hereLatest = await reply(here);
      const thereLatest = await reply(there, { spaceId: space.id });
      const page = await list(owner, `/api/orgs/${owner.orgId}/runs?fold=conversation`);
      expect(idsOf(page)).toEqual([thereLatest, hereLatest]);
      expect(page.total).toBe(2);
      expect(page.data.map((row) => row.conversation)).toMatchObject([{ total: 2 }, { total: 2 }]);
    });
  });

  describe("in_conversation", () => {
    it("tells the messages of conversations from the other runs, and splits the list in two", async () => {
      const opener = await seed();
      const alone = await seed();
      const second = await reply(opener);
      const talk = await seed({ messageField: "request" });
      const orphan = await reply("run_deleted_opener", { previousRunId: null });
      for (const [value, kept] of [
        ["true", [orphan, second, opener]],
        ["false", [talk, alone]],
        ["", [orphan, talk, second, alone, opener]],
      ] as const) {
        for (const path of [
          ...bothLists(`?in_conversation=${value}`),
          `${AGENT_RUNS}?in_conversation=${value}`,
        ]) {
          const page = await list(owner, path);
          expect(idsOf(page)).toEqual([...kept]);
          expect(page.total).toBe(kept.length);
        }
      }
      expect(idsOf(await list(owner, "/api/runs?in_conversation=true&fold=conversation"))).toEqual([
        orphan,
        second,
      ]);
      expect(idsOf(await list(owner, "/api/runs?in_conversation=false&fold=conversation"))).toEqual(
        [talk, alone],
      );
    });

    it("does not tell a caller that a run they may not read continues theirs", async () => {
      const opener = await seed();
      await reply(opener, { userId: owner.user.id });
      expect(idsOf(await list(member, "/api/runs?in_conversation=true"))).toEqual([]);
      const page = await list(member, "/api/runs?in_conversation=false");
      expect(idsOf(page)).toEqual([opener]);
      expect(page.data[0]!.conversation).toBeNull();
    });
  });

  describe("conversation_id", () => {
    it("keeps the opener and all that continue it", async () => {
      const opener = await seed();
      await seed();
      const second = await reply(opener);
      const third = await reply(opener, { previousRunId: second });
      for (const path of [
        ...bothLists(`?conversation_id=${opener}`),
        `${AGENT_RUNS}?conversation_id=${opener}`,
      ]) {
        const page = await list(owner, path);
        expect(idsOf(page)).toEqual([third, second, opener]);
        expect(page.total).toBe(3);
      }
      await db.delete(runs).where(eq(runs.id, opener));
      expect(idsOf(await list(owner, `/api/runs?conversation_id=${opener}`))).toEqual([
        third,
        second,
      ]);
    });

    it("matches nothing for a later message, an unknown id or an unreadable conversation", async () => {
      const opener = await seed({ userId: owner.user.id });
      const second = await reply(opener, { userId: owner.user.id });
      const stranger = await createTestContext({ orgSlug: "stranger" });
      for (const [ctx, id] of [
        [owner, second],
        [owner, "run_unknown"],
        [member, opener],
        [stranger, opener],
      ] as const) {
        const page = await list(ctx, `/api/runs?conversation_id=${id}`);
        expect(page).toMatchObject({ data: [], total: 0 });
      }
    });
  });

  it("filters the summary, which takes no fold", async () => {
    const opener = await seed({ cost: 1 });
    await reply(opener, { cost: 2, status: "failed" });
    await seed({ cost: 4 });
    const summary = async (query: string) => {
      const res = await app.request(`/api/orgs/${owner.orgId}/runs/summary?${query}`, {
        headers: authHeaders(owner),
      });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
    expect((await summary("in_conversation=true")).body).toMatchObject({ total: 2, cost: 3 });
    expect((await summary("in_conversation=false")).body).toMatchObject({ total: 1, cost: 4 });
    expect((await summary(`conversation_id=${opener}`)).body).toMatchObject({
      total: 2,
      failed: 1,
    });
    expect(await summary("fold=conversation")).toMatchObject({
      status: 400,
      body: { code: "invalid_request", param: "fold" },
    });
  });

  it("refuses an unknown value", async () => {
    const schedule = await seedSchedule({
      packageId: AGENT,
      orgId: owner.orgId,
      spaceId: owner.defaultSpaceId,
      userId: member.user.id,
    });
    for (const list of ["/api/runs", `/api/orgs/${owner.orgId}/runs`, AGENT_RUNS].concat(
      `/api/schedules/${schedule.id}/runs`,
    )) {
      for (const [param, value] of [
        ["fold", "agent"],
        ["in_conversation", "yes"],
      ]) {
        const res = await app.request(`${list}?${param}=${value}`, { headers: authHeaders(owner) });
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ code: "invalid_request", param });
      }
    }
  });

  describe("conversation", () => {
    it("is null for a run in none, whether or not its agent names a message field", async () => {
      expect(await conversationOf(owner, await seed())).toBeNull();
      expect(await conversationOf(owner, await seed({ messageField: "request" }))).toBeNull();
    });

    it("adds up every message, whatever the list keeps, on each of its rows", async () => {
      const opener = await seed({ status: "failed", cost: 1, costPricingStatus: "priced" });
      await reply(opener, { status: "timeout", cost: 2, costPricingStatus: "partial" });
      await reply(opener, { status: "running" });
      const latest = await reply(opener, { status: "pending" });
      const whole = {
        id: null,
        title: null,
        total: 4,
        active: 2,
        failed: 2,
        unread: false,
        cost: 3,
        cost_pricing_status: "partial",
      };
      const page = await list(owner, "/api/runs?status=failed,pending");
      expect(idsOf(page)).toEqual([latest, opener]);
      expect(page.data.map((row) => row.conversation)).toEqual([whole, whole]);
      expect(await conversationOf(owner, opener)).toEqual(whole);
    });

    it("counts only what the caller may read", async () => {
      const opener = await seed({ cost: 1 });
      const own = await reply(opener, { cost: 2 });
      await reply(opener, { cost: 4, userId: owner.user.id, status: "failed" });
      expect(await conversationOf(member, own)).toMatchObject({ total: 2, failed: 0, cost: 3 });
      expect(await conversationOf(owner, own)).toMatchObject({ total: 3, failed: 1, cost: 7 });
    });

    it("says whether the caller has not read one of its messages", async () => {
      const opener = await seed();
      const latest = await reply(opener);
      await unread(opener);
      expect(await conversationOf(member, latest)).toMatchObject({ unread: true });
      expect(await conversationOf(owner, latest)).toMatchObject({ unread: false });
    });

    it("costs what its messages and their sub-runs cost", async () => {
      const root = await seed({ cost: 8, costPricingStatus: "priced" });
      await reply(root, { cost: 1, costPricingStatus: "priced" });
      const middle = await under(root, root, { cost: 0.5, costPricingStatus: "partial" });
      await under(root, middle, { cost: 0.25, status: "failed" });
      const deleted = await under(root, root, { cost: 16 });
      await under(root, deleted, { cost: 0.125 });
      await db.delete(runs).where(eq(runs.id, deleted));
      await seed({ originRunId: root, cost: 32 });
      const [row] = (await list(owner, `/api/runs?id=${root}`)).data;
      expect(row!.sub_runs).toMatchObject({ total: 3, cost: 0.875 });
      expect(row!.conversation).toMatchObject({
        total: 2,
        failed: 0,
        cost: 9.875,
        cost_pricing_status: "partial",
      });
    });

    it("counts once a run that is below one message and another message itself", async () => {
      const lead = await seed({ cost: 1 });
      const second = await under(lead, lead, { conversationId: lead, cost: 2 });
      await under(lead, second, { cost: 4 });
      expect(await conversationOf(owner, lead)).toMatchObject({ total: 2, cost: 7 });
      expect(await conversationOf(owner, second)).toMatchObject({ total: 2, cost: 7 });
    });

    it("has no cost when none is known, and skips an unknown one", async () => {
      const opener = await seed({ costPricingStatus: "unpriced" });
      await reply(opener);
      expect(await conversationOf(owner, opener)).toMatchObject({
        cost: null,
        cost_pricing_status: "unpriced",
      });
      await reply(opener, { cost: 0.5, costPricingStatus: "priced" });
      expect(await conversationOf(owner, opener)).toMatchObject({
        cost: 0.5,
        cost_pricing_status: "unpriced",
      });
    });

    it("costs a page one read, and none when the fields leave it out", async () => {
      const opener = await seed();
      await reply(opener);
      await seed({ messageField: "request" });
      const reads = async (query: string) => {
        const statements = spyOn(db, "execute");
        try {
          await list(owner, `/api/runs?${query}`);
          return statements.mock.calls.length;
        } finally {
          statements.mockRestore();
        }
      };
      const none = await reads("fields=status");
      expect(await reads("fields=status,sub_runs")).toBe(none + 1);
      expect(await reads("fields=status,conversation")).toBe(none + 1);
    });
  });
});
