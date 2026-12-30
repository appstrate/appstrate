// SPDX-License-Identifier: Apache-2.0

/**
 * One tree of four levels, read as a caller reads it (#2774): the `level` and `root_run_id`
 * filters, the `origin_run`, `previous_run` and `sub_runs` of a row, and the runs, their summary and
 * the files of the conversation that launched it.
 *
 *     root (launched by the conversation)
 *     ├─ middle
 *     │  ├─ failed
 *     │  │  └─ deepest
 *     │  └─ timedOut
 *     ├─ active
 *     ├─ unpriced
 *     ├─ (a run deleted since)
 *     │  └─ adopted   — hangs from the root
 *     └╌ viaMcp       — launched through the MCP server: a root of its own
 */

import { describe, it, expect, beforeEach, spyOn } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import { prefixedId } from "@appstrate/db/ids";
import { chatSessions, fileLinks, files, packages, runs } from "@appstrate/db/schema";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import {
  authHeaders,
  createTestContext,
  memberContext,
  type TestContext,
} from "../../helpers/auth.ts";
import { ensurePersonalSpaceFor } from "../../helpers/personal-space.ts";
import {
  seedAgent,
  seedApiKey,
  seedEndUser,
  seedPackage,
  seedRun,
  seedSchedule,
  seedSpace,
} from "../../helpers/seed.ts";

const app = getTestApp();

type Row = Record<string, unknown> & { id: string };
interface Page {
  data: Row[];
  total: number;
  hasMore: boolean;
}

describe("run tree reads", () => {
  let owner: TestContext;
  /** Launched the tree; holds `runs:read`, not `runs:read-all`. */
  let launcher: TestContext;
  let sessionId: string;
  let agentId: string;
  let ids: Record<
    | "root"
    | "middle"
    | "failed"
    | "deepest"
    | "timedOut"
    | "active"
    | "unpriced"
    | "adopted"
    | "viaMcp"
    | "alone",
    string
  >;

  beforeEach(async () => {
    await truncateAll();
    owner = await createTestContext({ orgSlug: "runtree" });
    launcher = await memberContext(owner, "member", "operator");
    agentId = (await seedAgent({ id: "@runtree/agent", orgId: owner.orgId })).id;
    sessionId = `chs_${crypto.randomUUID()}`;
    await db
      .insert(chatSessions)
      .values({ id: sessionId, orgId: owner.orgId, userId: launcher.user.id });

    let minute = 0;
    const seed = async (row: Partial<typeof runs.$inferInsert>) =>
      (
        await seedRun({
          packageId: agentId,
          orgId: owner.orgId,
          spaceId: owner.defaultSpaceId,
          userId: launcher.user.id,
          status: "success",
          startedAt: new Date(Date.UTC(2026, 11, 1, 10, minute++)),
          ...row,
        })
      ).id;
    const root = await seed({
      originChatSessionId: sessionId,
      cost: 8,
      costPricingStatus: "priced",
      toolCallCount: 6,
    });
    const under = (parent: string, row: Partial<typeof runs.$inferInsert>) =>
      seed({ originRunId: parent, rootRunId: root, ...row });
    const middle = await under(root, { cost: 0.5, costPricingStatus: "priced", toolCallCount: 3 });
    const failed = await under(middle, {
      status: "failed",
      cost: 0.25,
      costPricingStatus: "priced",
      toolCallCount: 1,
    });
    const deepest = await under(failed, {
      cost: 0.0625,
      costPricingStatus: "partial",
      toolCallCount: 7,
    });
    const timedOut = await under(middle, { status: "timeout", toolCallCount: 0 });
    const active = await under(root, { status: "running", toolCallCount: 4 });
    const unpriced = await under(root, { costPricingStatus: "unpriced", toolCallCount: 5 });
    const deleted = await under(root, { cost: 16, toolCallCount: 100 });
    const adopted = await under(deleted, {
      cost: 0.125,
      costPricingStatus: "partial",
      toolCallCount: 2,
    });
    const viaMcp = await seed({
      originRunId: root,
      status: "failed",
      cost: 32,
      costPricingStatus: "unpriced",
      toolCallCount: 50,
    });
    const alone = await seed({});
    await db.delete(runs).where(eq(runs.id, deleted));
    ids = { root, middle, failed, deepest, timedOut, active, unpriced, adopted, viaMcp, alone };
  });

  const namesOf = (rows: readonly { id: string }[]) =>
    rows.map((row) => Object.entries(ids).find(([, id]) => id === row.id)?.[0]).sort();

  async function list(ctx: TestContext, path: string): Promise<Page> {
    const res = await app.request(path, { headers: authHeaders(ctx) });
    expect(res.status).toBe(200);
    return (await res.json()) as Page;
  }

  async function detail(ctx: TestContext, prefix: string, id: string): Promise<Row> {
    const res = await app.request(`${prefix}/${id}`, { headers: authHeaders(ctx) });
    expect(res.status).toBe(200);
    return (await res.json()) as Row;
  }

  /** The same query on the two lists that take the filters. */
  const bothLists = (query: string) => [
    `/api/runs${query}`,
    `/api/orgs/${owner.orgId}/runs${query}`,
  ];

  const AGENT_RUNS = "/api/agents/@runtree/agent/runs";
  const ROOTS = ["alone", "root", "viaMcp"];
  const MEMBERS = ["active", "adopted", "deepest", "failed", "middle", "timedOut", "unpriced"];

  /** What the seeded tree adds up to, below its root and below its middle run. */
  const BELOW_ROOT = {
    total: 7,
    active: 1,
    failed: 2,
    cost: 0.9375,
    cost_pricing_status: "unpriced",
    tool_call_count: 22,
  };
  const BELOW_MIDDLE = {
    total: 3,
    active: 0,
    failed: 2,
    cost: 0.3125,
    cost_pricing_status: "partial",
    tool_call_count: 8,
  };

  describe("level", () => {
    it("keeps the roots, an MCP-launched run among them, or the sub-runs", async () => {
      for (const path of bothLists("?level=root")) {
        const page = await list(owner, path);
        expect(namesOf(page.data)).toEqual(ROOTS);
        expect(page.total).toBe(3);
      }
      for (const path of bothLists("?level=sub")) {
        const page = await list(owner, path);
        expect(namesOf(page.data)).toEqual(MEMBERS);
        expect(page.total).toBe(7);
      }
    });

    it("combines with the other filters", async () => {
      const page = await list(owner, "/api/runs?level=sub&status=failed,timeout");
      expect(namesOf(page.data)).toEqual(["failed", "timedOut"]);
    });

    it("lists every run when absent or empty", async () => {
      for (const path of [...bothLists(""), ...bothLists("?level=")]) {
        const page = await list(owner, path);
        expect(namesOf(page.data)).toEqual([...ROOTS, ...MEMBERS].sort());
        expect(page.total).toBe(10);
      }
    });

    it("refuses an unknown value", async () => {
      for (const path of bothLists("?level=child")) {
        const res = await app.request(path, { headers: authHeaders(owner) });
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ param: "level" });
      }
    });

    it("makes a root of a sub-run whose root was deleted", async () => {
      await db.delete(runs).where(eq(runs.id, ids.root));
      const page = await list(owner, "/api/runs?level=root");
      expect(namesOf(page.data)).toEqual([...ROOTS, ...MEMBERS].filter((n) => n !== "root").sort());
    });
  });

  describe("a child launched in another space", () => {
    it("is a root where the caller does not read what is above it", async () => {
      const personal = await ensurePersonalSpaceFor(owner.orgId, launcher.user.id);
      const seed = async (row: Partial<typeof runs.$inferInsert> & { spaceId: string }) =>
        (
          await seedRun({
            packageId: agentId,
            orgId: owner.orgId,
            userId: launcher.user.id,
            ...row,
          })
        ).id;
      const top = await seed({ spaceId: personal.id });
      const there = { spaceId: owner.defaultSpaceId, rootRunId: top };
      const child = await seed({ ...there, originRunId: top });
      const grandchild = await seed({ ...there, originRunId: child });
      const kept = async (ctx: TestContext, path: string) =>
        (await list(ctx, path)).data
          .map((row) => row.id)
          .filter((id) => [top, child, grandchild].includes(id));

      const across = `/api/orgs/${owner.orgId}/runs`;
      expect(await kept(launcher, `${across}?level=root`)).toEqual([top]);
      expect((await kept(launcher, `${across}?level=sub`)).sort()).toEqual(
        [child, grandchild].sort(),
      );
      // A colleague of the space, and the launcher looking at that space alone.
      for (const [ctx, path] of [
        [owner, across],
        [owner, "/api/runs"],
        [launcher, "/api/runs"],
      ] as const) {
        expect(await kept(ctx, `${path}?level=root`)).toEqual([child]);
        expect(await kept(ctx, `${path}?level=sub`)).toEqual([grandchild]);
      }
    });
  });

  describe("root_run_id", () => {
    it("lists the sub-runs of a root at every depth, and nothing of a middle run", async () => {
      for (const path of bothLists(`?root_run_id=${ids.root}`)) {
        const page = await list(owner, path);
        expect(namesOf(page.data)).toEqual(MEMBERS);
        expect(page.total).toBe(7);
      }
      for (const id of [ids.middle, ids.viaMcp, "run_unknown"]) {
        expect((await list(owner, `/api/runs?root_run_id=${id}`)).total).toBe(0);
      }
    });

    it("pages through them", async () => {
      const seen: Row[] = [];
      let cursor = "";
      for (const size of [4, 3]) {
        const page = await list(owner, `/api/runs?root_run_id=${ids.root}&limit=4${cursor}`);
        expect(page.data).toHaveLength(size);
        expect(page.total).toBe(7);
        expect(page.hasMore).toBe(size === 4);
        seen.push(...page.data);
        cursor = `&startingAfter=${page.data.at(-1)!.id}`;
      }
      expect(namesOf(seen)).toEqual(MEMBERS);
    });
  });

  describe("context_chat_session_id", () => {
    const CONVERSATION = ["root", ...MEMBERS].sort();
    const summaryPath = (query: string) => `/api/orgs/${owner.orgId}/runs/summary${query}`;

    async function summary(ctx: TestContext, query: string): Promise<Record<string, unknown>> {
      const res = await app.request(summaryPath(query), { headers: authHeaders(ctx) });
      expect(res.status, await res.clone().text()).toBe(200);
      return (await res.json()) as Record<string, unknown>;
    }

    /** Every row of the organization's list for `query`, read three at a time. */
    async function everyPage(ctx: TestContext, query: string): Promise<Row[]> {
      const rows: Row[] = [];
      for (let cursor = ""; ;) {
        const page = await list(ctx, `/api/orgs/${owner.orgId}/runs${query}&limit=3${cursor}`);
        rows.push(...page.data);
        if (!page.hasMore) {
          expect(page.total).toBe(rows.length);
          return rows;
        }
        cursor = `&startingAfter=${page.data.at(-1)!.id}`;
      }
    }

    const sumOf = (rows: Row[]) => {
      const known = (key: string) => rows.map((row) => row[key]).filter((value) => value !== null);
      const total = (values: unknown[]) => (values as number[]).reduce((sum, n) => sum + n, 0);
      const statuses = known("cost_pricing_status");
      return {
        object: "runs_summary",
        total: rows.length,
        active: rows.filter((row) => row.status === "running").length,
        failed: rows.filter((row) => row.status === "failed" || row.status === "timeout").length,
        cost: known("cost").length ? total(known("cost")) : null,
        cost_pricing_status:
          ["unpriced", "partial", "priced"].find((status) => statuses.includes(status)) ?? null,
        tool_call_count:
          known("tool_call_count").length === rows.length ? total(known("tool_call_count")) : null,
      };
    };

    it("lists what the conversation launched and every run below, an MCP-launched run aside", async () => {
      for (const path of bothLists(`?context_chat_session_id=${sessionId}`)) {
        const page = await list(launcher, path);
        expect(namesOf(page.data)).toEqual(CONVERSATION);
        expect(page.total).toBe(8);
      }
      for (const path of bothLists(`?chat_session_id=${sessionId}`)) {
        expect(namesOf((await list(launcher, path)).data)).toEqual(["root"]);
      }
    });

    it("composes with the other filters", async () => {
      await db.update(runs).set({ agentName: "Collector" }).where(eq(runs.id, ids.timedOut));
      await db.update(runs).set({ agentName: "Collector" }).where(eq(runs.id, ids.alone));
      for (const [query, names] of [
        ["status=failed,timeout", ["failed", "timedOut"]],
        ["q=collector", ["timedOut"]],
        ["level=root", ["root"]],
        ["level=sub", MEMBERS],
        [`root_run_id=${ids.root}&status=running`, ["active"]],
        [`chat_session_id=${sessionId}`, ["root"]],
      ] as const) {
        for (const path of bothLists(`?context_chat_session_id=${sessionId}&${query}`)) {
          expect(namesOf((await list(launcher, path)).data), query).toEqual([...names]);
        }
      }
    });

    it("answers what the pages of the same filters add up to", async () => {
      const conversation = `?context_chat_session_id=${sessionId}`;
      expect(await summary(launcher, conversation)).toEqual({
        object: "runs_summary",
        ...BELOW_ROOT,
        total: 8,
        cost: 8.9375,
        tool_call_count: 28,
      });
      await db.update(runs).set({ toolCallCount: null }).where(eq(runs.id, ids.failed));
      // A run outlives its agent, and still counts as one of a package.
      const gone = await seedAgent({ id: "@runtree/gone", orgId: owner.orgId });
      await db.update(runs).set({ packageId: gone.id }).where(eq(runs.id, ids.middle));
      await db.delete(packages).where(eq(packages.id, gone.id));
      const inline = await seedPackage({
        id: "@runtree/inline",
        orgId: owner.orgId,
        ephemeral: true,
      });
      await db.update(runs).set({ packageId: inline.id }).where(eq(runs.id, ids.deepest));
      for (const [ctx, query] of [
        [launcher, conversation],
        [launcher, `${conversation}&status=failed,timeout`],
        [launcher, `${conversation}&status=running`],
        [launcher, `${conversation}&level=root`],
        [launcher, "?kind=package"],
        [launcher, "?kind=inline"],
        [owner, "?level=sub"],
        [owner, "?user=me"],
        [owner, conversation],
      ] as const) {
        const rows = await everyPage(ctx, query);
        expect(await summary(ctx, query), query).toEqual(sumOf(rows));
      }
    });

    it("refuses what only a page takes, and what the lists refuse", async () => {
      for (const [query, param] of [
        ["limit=1", "limit"],
        [`startingAfter=${ids.root}`, "startingAfter"],
        ["fields=id", "fields"],
        ["status=broken", "status"],
        ["session=x", "session"],
      ]) {
        const res = await app.request(summaryPath(`?${query}`), { headers: authHeaders(launcher) });
        expect(res.status, query).toBe(400);
        expect(await res.json()).toMatchObject({ param });
      }
    });

    const holdsNothing = async (ctx: TestContext, id: string) => {
      const query = `?context_chat_session_id=${id}`;
      for (const path of bothLists(query)) {
        expect(await list(ctx, path)).toMatchObject({ data: [], total: 0, hasMore: false });
      }
      expect(await summary(ctx, query)).toEqual(sumOf([]));
    };

    it("answers nothing for a session that is not the caller's", async () => {
      // `runs:read-all` reads the runs, not whose conversation they belong to.
      await holdsNothing(owner, sessionId);
      await holdsNothing(launcher, "chs_unknown");
      // The caller's own session, of another organization.
      const elsewhere = await createTestContext({ orgSlug: "runtree-elsewhere" });
      const foreign = `chs_${crypto.randomUUID()}`;
      await db
        .insert(chatSessions)
        .values({ id: foreign, orgId: elsewhere.orgId, userId: launcher.user.id });
      await holdsNothing(launcher, foreign);
    });

    it("answers an end-user nothing, on the session of the key's own member", async () => {
      const key = await seedApiKey({
        orgId: owner.orgId,
        spaceId: owner.defaultSpaceId,
        createdBy: launcher.user.id,
        scopes: ["runs:read"],
      });
      const endUser = await seedEndUser({ orgId: owner.orgId, spaceId: owner.defaultSpaceId });
      await db.update(runs).set({ userId: null, endUserId: endUser.id });
      const read = async (headers: Record<string, string>) =>
        (
          (await (
            await app.request(`/api/runs?context_chat_session_id=${sessionId}`, {
              headers: { Authorization: `Bearer ${key.rawKey}`, ...headers },
            })
          ).json()) as Page
        ).total;
      expect(await read({ "Appstrate-User": endUser.id })).toBe(0);
      await db.update(runs).set({ userId: launcher.user.id, endUserId: null });
      expect(await read({})).toBe(8);
    });

    it("keeps each run under its own space's grant", async () => {
      // An author who reads its own runs only, in a conversation whose runs are another member's.
      const reader = await memberContext(owner, "member", "operator");
      const query = `?context_chat_session_id=${sessionId}`;
      await db
        .update(chatSessions)
        .set({ userId: reader.user.id })
        .where(eq(chatSessions.id, sessionId));
      await holdsNothing(reader, sessionId);
      // With `runs:read-all`, all of them.
      await db
        .update(chatSessions)
        .set({ userId: owner.user.id })
        .where(eq(chatSessions.id, sessionId));
      expect((await summary(owner, query)).total).toBe(8);
      // A run of the conversation in a space its author no longer reaches is not counted.
      const lost = await seedSpace({ orgId: owner.orgId, name: "Lost", visibility: "closed" });
      await db
        .update(chatSessions)
        .set({ userId: launcher.user.id })
        .where(eq(chatSessions.id, sessionId));
      await seedRun({
        packageId: agentId,
        orgId: owner.orgId,
        spaceId: lost.id,
        userId: launcher.user.id,
        originChatSessionId: sessionId,
      });
      expect((await summary(launcher, query)).total).toBe(8);
      expect(await everyPage(launcher, query)).toHaveLength(8);
    });
  });

  describe("visibility", () => {
    it("shows the tree to the member who launched it, and nothing of it to another member", async () => {
      const other = await memberContext(owner, "member", "operator");
      for (const query of ["?level=root", "?level=sub", `?root_run_id=${ids.root}`]) {
        for (const path of bothLists(query)) {
          expect((await list(launcher, path)).total).toBe(query === "?level=root" ? 3 : 7);
          expect(await list(other, path)).toMatchObject({ data: [], total: 0 });
        }
      }
      const res = await app.request(`/api/runs/${ids.root}`, { headers: authHeaders(other) });
      expect(res.status).toBe(404);
    });
  });

  describe("sub_runs", () => {
    const below = (page: Page, id: string) => page.data.find((row) => row.id === id)?.sub_runs;

    it("adds up the runs below a root and below a middle run, on every list", async () => {
      for (const path of [...bothLists(""), AGENT_RUNS]) {
        const page = await list(launcher, path);
        expect(below(page, ids.root)).toEqual(BELOW_ROOT);
        expect(below(page, ids.middle)).toEqual(BELOW_MIDDLE);
        for (const id of [ids.deepest, ids.adopted, ids.viaMcp, ids.alone]) {
          expect(below(page, id)).toBeNull();
        }
      }
    });

    it("counts runs the page leaves out", async () => {
      const page = await list(owner, `/api/runs?level=root&status=success`);
      expect(below(page, ids.root)).toEqual(BELOW_ROOT);
    });

    it("is on both detail reads", async () => {
      for (const prefix of bothLists("")) {
        for (const [id, expected] of [
          [ids.root, BELOW_ROOT],
          [ids.middle, BELOW_MIDDLE],
          [ids.alone, null],
        ] as const) {
          expect((await detail(launcher, prefix, id)).sub_runs).toEqual(expected);
        }
      }
    });

    it("says what is not known: no cost, no price, a tool call count missing", async () => {
      await db
        .update(runs)
        .set({ cost: null, costPricingStatus: null, toolCallCount: null })
        .where(inArray(runs.id, [ids.failed, ids.deepest]));
      const page = await list(owner, "/api/runs");
      expect(below(page, ids.middle)).toEqual({
        ...BELOW_MIDDLE,
        cost: null,
        cost_pricing_status: null,
        tool_call_count: null,
      });
      expect(below(page, ids.root)).toEqual({ ...BELOW_ROOT, cost: 0.625, tool_call_count: null });
    });

    it("cost a page one read, and none when the fields leave them out", async () => {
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
    });
  });

  describe("origin_run", () => {
    const originOf = (page: Page, id: string) => page.data.find((row) => row.id === id)?.origin_run;

    /** `id` as the row it launched describes it. */
    const described = (id: string, own: Record<string, unknown> = {}) => ({
      id,
      runNumber: null,
      status: "success",
      spaceId: owner.defaultSpaceId,
      packageId: agentId,
      agent_name: null,
      package_ephemeral: false,
      ...own,
    });

    const seedIn = async (
      spaceId: string,
      userId: string,
      row: { originRunId?: string; runNumber?: number },
    ) => (await seedRun({ packageId: agentId, orgId: owner.orgId, spaceId, userId, ...row })).id;

    it("names the parent of a sub-run and the launcher of an MCP-launched run, on every read", async () => {
      await db
        .update(runs)
        .set({ runNumber: 42, agentName: "Root agent" })
        .where(eq(runs.id, ids.root));
      const root = described(ids.root, { runNumber: 42, agent_name: "Root agent" });
      const expected: [string, unknown][] = [
        [ids.root, null],
        [ids.alone, null],
        [ids.middle, root],
        [ids.viaMcp, root],
        [ids.failed, described(ids.middle)],
      ];
      for (const path of [...bothLists(""), AGENT_RUNS]) {
        const page = await list(launcher, path);
        for (const [id, origin] of expected) expect(originOf(page, id)).toEqual(origin);
      }
      for (const prefix of bothLists("")) {
        for (const [id, origin] of expected) {
          expect((await detail(launcher, prefix, id)).origin_run).toEqual(origin);
        }
      }
    });

    it("is null once that run is deleted", async () => {
      expect(originOf(await list(owner, "/api/runs"), ids.adopted)).toBeNull();
      expect((await detail(owner, "/api/runs", ids.adopted)).origin_run).toBeNull();
    });

    it("names an inline launcher as such, and one whose agent was deleted", async () => {
      const shadow = await seedAgent({ id: "@inline/shadow", orgId: owner.orgId, ephemeral: true });
      await db.update(runs).set({ packageId: shadow.id }).where(eq(runs.id, ids.root));
      await db.update(runs).set({ packageId: null }).where(eq(runs.id, ids.middle));
      const page = await list(owner, "/api/runs");
      expect(originOf(page, ids.viaMcp)).toEqual(
        described(ids.root, { packageId: shadow.id, package_ephemeral: true }),
      );
      expect(originOf(page, ids.failed)).toEqual(described(ids.middle, { packageId: null }));
    });

    it("says nothing of a launcher the caller may not read, or in a space the request leaves out", async () => {
      const elsewhere = await seedSpace({
        orgId: owner.orgId,
        name: "Elsewhere",
        visibility: "closed",
      });
      // The launcher's own run: it is the space it does not reach, not the run's actor.
      const hidden = await seedIn(elsewhere.id, launcher.user.id, { runNumber: 7 });
      const foreign = await seedIn(owner.defaultSpaceId, owner.user.id, { runNumber: 9 });
      const [oneSpace, everySpace] = bothLists("") as [string, string];
      const hiddenRow = described(hidden, {
        status: "pending",
        spaceId: elsewhere.id,
        runNumber: 7,
      });
      const foreignRow = described(foreign, { status: "pending", runNumber: 9 });
      for (const [originRunId, reads] of [
        [
          hidden,
          [
            [launcher, oneSpace, null],
            [launcher, everySpace, null],
            [owner, oneSpace, null],
            [owner, everySpace, hiddenRow],
          ],
        ],
        [
          foreign,
          [
            [launcher, oneSpace, null],
            [launcher, everySpace, null],
            [owner, oneSpace, foreignRow],
            [owner, everySpace, foreignRow],
          ],
        ],
      ] as const) {
        const id = await seedIn(owner.defaultSpaceId, launcher.user.id, { originRunId });
        for (const [ctx, path, origin] of reads) {
          const page = await list(ctx, path);
          expect(page.data.find((row) => row.id === id)!.origin_run_id).toBe(originRunId);
          expect(originOf(page, id)).toEqual(origin);
          expect((await detail(ctx, path, id)).origin_run).toEqual(origin);
        }
      }
    });

    it("names a run the caller may read and the list's filter leaves out", async () => {
      const id = await seedIn(owner.defaultSpaceId, owner.user.id, { originRunId: ids.root });
      for (const path of bothLists("?user=me")) {
        const page = await list(owner, path);
        expect(page.data.map((row) => row.id)).toEqual([id]);
        expect(originOf(page, id)).toEqual(described(ids.root));
      }
    });
  });

  describe("previous_run", () => {
    const previousOf = (row: Row) => [row.previous_response_id, row.previous_run];
    const rowOf = (page: Page, id: string) => page.data.find((row) => row.id === id)!;
    const continuing = (previousRunId: string, row: Partial<typeof runs.$inferInsert> = {}) =>
      db
        .update(runs)
        .set({ previousRunId, conversationId: previousRunId, ...row })
        .where(eq(runs.id, ids.alone));

    it("names the run a run continues, on every read, beside the one that launched it", async () => {
      await db
        .update(runs)
        .set({ runNumber: 41, agentName: "Root agent", status: "input_required" })
        .where(eq(runs.id, ids.root));
      await continuing(ids.root, { originRunId: ids.middle });
      const previous = {
        id: ids.root,
        runNumber: 41,
        status: "input_required",
        spaceId: owner.defaultSpaceId,
        packageId: agentId,
        agent_name: "Root agent",
        package_ephemeral: false,
      };
      for (const path of [...bothLists(""), AGENT_RUNS]) {
        const page = await list(launcher, path);
        const row = rowOf(page, ids.alone);
        expect(previousOf(row)).toEqual([ids.root, previous]);
        expect(row.origin_run).toMatchObject({ id: ids.middle });
        expect(previousOf(rowOf(page, ids.root))).toEqual([null, null]);
        // Launched by a run is not continuing it.
        expect(previousOf(rowOf(page, ids.middle))).toEqual([null, null]);
      }
      for (const prefix of bothLists("")) {
        expect(previousOf(await detail(launcher, prefix, ids.alone))).toEqual([ids.root, previous]);
      }
    });

    it("is null for a run the caller may not read, whose id stays", async () => {
      const foreign = await seedRun({
        packageId: agentId,
        orgId: owner.orgId,
        spaceId: owner.defaultSpaceId,
        userId: owner.user.id,
        runNumber: 9,
      });
      await continuing(foreign.id);
      for (const path of bothLists("")) {
        for (const [ctx, named] of [
          [launcher, null],
          [owner, expect.objectContaining({ id: foreign.id, runNumber: 9 })],
        ] as const) {
          for (const row of [
            rowOf(await list(ctx, path), ids.alone),
            await detail(ctx, path, ids.alone),
          ]) {
            expect(previousOf(row)).toEqual([foreign.id, named]);
          }
        }
      }
    });

    it("is null with its id once that run is deleted, the conversation still told", async () => {
      await continuing(ids.viaMcp);
      await db.delete(runs).where(eq(runs.id, ids.viaMcp));
      const row = rowOf(await list(owner, "/api/runs"), ids.alone);
      expect(previousOf(row)).toEqual([null, null]);
      expect(row.conversation_id).toBe(ids.viaMcp);
    });

    it("costs a page no read more than `origin_run`, however many rows continue one", async () => {
      const reads = async (query: string) => {
        const selects = spyOn(db, "select");
        try {
          await list(owner, `/api/runs?${query}`);
          return selects.mock.calls.length;
        } finally {
          selects.mockRestore();
        }
      };
      // The first read of all also fills the caches of the caller.
      await reads("fields=status");
      const none = await reads("fields=status");
      await db
        .update(runs)
        .set({ previousRunId: ids.root })
        .where(inArray(runs.id, [ids.alone, ids.viaMcp, ids.failed]));
      expect(await reads("fields=status")).toBe(none);
      expect(await reads("fields=previous_run")).toBe(none + 1);
      expect(await reads("fields=origin_run,previous_run")).toBe(none + 1);
    });
  });

  it("says them in a schedule's history", async () => {
    const schedule = await seedSchedule({
      packageId: agentId,
      orgId: owner.orgId,
      spaceId: owner.defaultSpaceId,
      userId: launcher.user.id,
    });
    await db
      .update(runs)
      .set({ scheduleId: schedule.id })
      .where(inArray(runs.id, [ids.root, ids.viaMcp]));
    await db.update(runs).set({ previousRunId: ids.root }).where(eq(runs.id, ids.viaMcp));
    const history = await list(launcher, `/api/schedules/${schedule.id}/runs`);
    expect(history.data).toMatchObject([
      {
        id: ids.viaMcp,
        origin_run: { id: ids.root },
        previous_run: { id: ids.root },
        sub_runs: null,
      },
      { id: ids.root, origin_run: null, previous_run: null, sub_runs: BELOW_ROOT },
    ]);
  });

  it("reads and answers of the other runs only what `fields` selects", async () => {
    const only = async (query: string, id: string) =>
      (await list(owner, `/api/runs?${query}`)).data.find((row) => row.id === id);
    expect(await only("fields=sub_runs,tool_call_count", ids.root)).toEqual({
      id: ids.root,
      sub_runs: BELOW_ROOT,
      tool_call_count: 6,
    });
    expect(await only("fields=origin_run", ids.failed)).toMatchObject({
      origin_run: { id: ids.middle },
    });
    await db.update(runs).set({ previousRunId: ids.root }).where(eq(runs.id, ids.failed));
    expect(await only("fields=previous_run", ids.failed)).toEqual({
      id: ids.failed,
      previous_run: expect.objectContaining({ id: ids.root }),
    });
    expect(await only("fields=origin_run_id", ids.failed)).toEqual({
      id: ids.failed,
      origin_run_id: ids.middle,
    });
  });

  describe("files of the conversation", () => {
    const conversationFiles = async (ctx: TestContext) => {
      const page = await list(ctx, `/api/files?context_chat_session_id=${sessionId}`);
      return page.data.map((file) => file.name).sort();
    };
    async function publish(runId: string, name: string): Promise<string> {
      const id = prefixedId("file");
      await db.insert(files).values({
        id,
        orgId: owner.orgId,
        spaceId: owner.defaultSpaceId,
        userId: launcher.user.id,
        runId,
        purpose: "agent_output",
        storageKey: `files/${id}`,
        name,
        mime: "text/plain",
        size: 1,
        sha256: "0".repeat(64),
      });
      return id;
    }

    it("are those of the whole tree it launched, MCP-launched runs aside", async () => {
      await publish(ids.root, "root.txt");
      await publish(ids.failed, "third-level.txt");
      await publish(ids.adopted, "adopted.txt");
      await publish(ids.viaMcp, "mcp.txt");
      const consumed = await publish(ids.alone, "consumed.txt");
      await publish(ids.alone, "elsewhere.txt");
      await db
        .insert(fileLinks)
        .values({ fileId: consumed, consumerRunId: ids.timedOut, orgId: owner.orgId });

      expect(await conversationFiles(launcher)).toEqual([
        "adopted.txt",
        "consumed.txt",
        "root.txt",
        "third-level.txt",
      ]);
      // The conversation is its author's: `runs:read-all` does not open it.
      expect(await conversationFiles(owner)).toEqual([]);
    });
  });
});
