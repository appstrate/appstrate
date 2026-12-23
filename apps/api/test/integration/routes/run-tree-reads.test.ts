// SPDX-License-Identifier: Apache-2.0

/**
 * One tree of four levels, read as a caller reads it (#2774): the `level` and `root_run_id`
 * filters, the `origin_run` and the `sub_runs` figures of a row, and the files of the conversation that launched it.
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

import { describe, it, expect, beforeEach } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import { prefixedId } from "@appstrate/db/ids";
import { chatSessions, fileLinks, files, runs } from "@appstrate/db/schema";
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
  });

  describe("origin_run", () => {
    const originOf = (page: Page, id: string) => page.data.find((row) => row.id === id)?.origin_run;

    /** `id` as the row it launched describes it. */
    const described = (id: string, own: Record<string, unknown> = {}) => ({
      id,
      runNumber: null,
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
      const hiddenRow = described(hidden, { spaceId: elsewhere.id, runNumber: 7 });
      const foreignRow = described(foreign, { runNumber: 9 });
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

  it("says both in a schedule's history", async () => {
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
    const history = await list(launcher, `/api/schedules/${schedule.id}/runs`);
    expect(history.data).toMatchObject([
      { id: ids.viaMcp, origin_run: { id: ids.root }, sub_runs: null },
      { id: ids.root, origin_run: null, sub_runs: BELOW_ROOT },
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
