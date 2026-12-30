// SPDX-License-Identifier: Apache-2.0

/**
 * The exchanges held with runs (`previous_response_id`), as the run lists tell them: one row per run,
 * and the runs of one exchange (`exchange_id`). A chat session is another thing
 * (`chat_session_id`).
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { eq } from "drizzle-orm";
import { runs } from "@appstrate/db/schema";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import {
  authHeaders,
  createTestContext,
  memberContext,
  type TestContext,
} from "../../helpers/auth.ts";
import { seedAgent, seedRun, seedSchedule } from "../../helpers/seed.ts";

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

describe("run exchanges", () => {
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
  /** A run that continues `opener`, or another run of its exchange. */
  const reply = (opener: string, row: RunRow = {}) =>
    seed({ conversationId: opener, previousRunId: opener, ...row });

  async function list(ctx: TestContext, path: string): Promise<Page> {
    const res = await app.request(path, { headers: authHeaders(ctx) });
    expect(res.status).toBe(200);
    return (await res.json()) as Page;
  }
  const idsOf = (page: Page) => page.data.map((row) => row.id);

  const orgRuns = () => `/api/orgs/${owner.orgId}/runs`;

  /** The four run lists, that of a schedule of the member's among them. */
  async function everyList() {
    const { id: scheduleId } = await seedSchedule({
      packageId: AGENT,
      orgId: owner.orgId,
      spaceId: owner.defaultSpaceId,
      userId: member.user.id,
    });
    return {
      scheduleId,
      paths: ["/api/runs", orgRuns(), AGENT_RUNS, `/api/schedules/${scheduleId}/runs`],
    };
  }

  describe("one row per run", () => {
    it("lists and counts every run of an exchange, on every list, page after page", async () => {
      const { scheduleId, paths } = await everyList();
      const opener = await seed({ scheduleId });
      const alone = await seed({ scheduleId });
      const left = await reply(opener, { scheduleId, status: "failed" });
      const right = await reply(opener, { scheduleId });
      const last = await reply(opener, { scheduleId, previousRunId: left });
      for (const path of paths) {
        const whole = await list(owner, path);
        expect(idsOf(whole)).toEqual([last, right, left, alone, opener]);
        expect(whole.total).toBe(5);

        const ids: string[] = [];
        let page: Page | undefined;
        do {
          const after: string = page ? `&startingAfter=${ids.at(-1)}` : "";
          page = await list(owner, `${path}?limit=2${after}`);
          expect(page.total).toBe(5);
          ids.push(...idsOf(page));
        } while (page.hasMore);
        expect(ids).toEqual(idsOf(whole));
      }
    });

    it("leaves a reply out of the history of the schedule that fired the run it continues", async () => {
      const { scheduleId, paths } = await everyList();
      const fired = await seed({ scheduleId, cost: 1 });
      await reply(fired, { cost: 2, status: "failed" });
      const history = await list(member, paths[3]!);
      expect(history).toMatchObject({
        data: [{ id: fired, status: "success", cost: 1 }],
        total: 1,
      });
    });

    it("lists a reply at the level of its own run", async () => {
      const lead = await seed();
      const child = await seed({ rootRunId: lead, originRunId: lead });
      const resumedByParent = await reply(child, { rootRunId: lead, originRunId: lead });
      const continued = await reply(child);
      expect(idsOf(await list(owner, "/api/runs?level=root"))).toEqual([continued, lead]);
      expect(idsOf(await list(owner, "/api/runs?level=sub"))).toEqual([resumedByParent, child]);
    });
  });

  it("refuses `fold`, `in_conversation`, `conversation_id` and the field `conversation`, on every list and the summary", async () => {
    const { paths } = await everyList();
    const summary = `${orgRuns()}/summary`;
    for (const [path, query, param] of [
      ...[...paths, summary].flatMap((path) =>
        [
          ["fold=conversation", "fold"],
          ["fold=", "fold"],
          ["in_conversation=true", "in_conversation"],
          ["in_conversation=", "in_conversation"],
          ["conversation_id=run_x", "conversation_id"],
          ["conversation_id=", "conversation_id"],
        ].map(([query, param]) => [path, query, param]),
      ),
      ...paths.flatMap((path) =>
        ["conversation", "conversation_id"].map((field) => [path, `fields=id,${field}`, "fields"]),
      ),
    ]) {
      const res = await app.request(`${path}?${query}`, { headers: authHeaders(owner) });
      expect({ path, query, status: res.status }).toEqual({ path, query, status: 400 });
      expect(await res.json()).toMatchObject({ code: "invalid_request", param });
    }
  });

  it("says nothing of a run's whole exchange on its row or its detail", async () => {
    const opener = await seed();
    await reply(opener);
    const [row] = (await list(owner, `/api/runs?id=${opener}`)).data;
    const res = await app.request(`/api/runs/${opener}`, { headers: authHeaders(owner) });
    for (const run of [row, await res.json()]) {
      expect(run).toMatchObject({ id: opener });
      expect(run).not.toHaveProperty("conversation");
      expect(run).not.toHaveProperty("conversation_id");
    }
  });

  describe("exchange_id", () => {
    it("keeps the opener and all that continue it", async () => {
      const { scheduleId, paths } = await everyList();
      const opener = await seed({ scheduleId });
      await seed({ scheduleId });
      const second = await reply(opener, { scheduleId });
      const third = await reply(opener, { scheduleId, previousRunId: second });
      for (const path of paths) {
        const page = await list(owner, `${path}?exchange_id=${opener}`);
        expect(page.data.map((row) => [row.id, row.exchange_id])).toEqual([
          [third, opener],
          [second, opener],
          [opener, null],
        ]);
        expect(page.total).toBe(3);
      }
      await db.delete(runs).where(eq(runs.id, opener));
      expect(idsOf(await list(owner, `/api/runs?exchange_id=${opener}`))).toEqual([third, second]);
    });

    it("keeps, for a caller who may not read all of it, the runs they may", async () => {
      const opener = await seed();
      const others = await reply(opener, { userId: owner.user.id });
      const own = await reply(opener, { previousRunId: others });
      const query = `?exchange_id=${opener}`;
      for (const path of ["/api/runs", orgRuns(), AGENT_RUNS]) {
        expect(await list(member, path + query)).toMatchObject({
          data: [{ id: own, previous_response_id: others, previous_run: null }, { id: opener }],
          total: 2,
        });
        expect(idsOf(await list(owner, path + query))).toEqual([own, others, opener]);
      }
    });

    it("matches nothing for a later message, an unknown id or an unreadable exchange", async () => {
      const opener = await seed({ userId: owner.user.id });
      const second = await reply(opener, { userId: owner.user.id });
      const stranger = await createTestContext({ orgSlug: "stranger" });
      for (const [ctx, id] of [
        [owner, second],
        [owner, "run_unknown"],
        [member, opener],
        [stranger, opener],
      ] as const) {
        const page = await list(ctx, `/api/runs?exchange_id=${id}`);
        expect(page).toMatchObject({ data: [], total: 0 });
      }
    });

    it("sums an exchange in the summary, its sub-runs left out", async () => {
      const opener = await seed({ cost: 1 });
      await seed({ rootRunId: opener, originRunId: opener, cost: 8 });
      await reply(opener, { cost: 2, status: "failed" });
      await seed({ cost: 4 });
      const res = await app.request(`${orgRuns()}/summary?exchange_id=${opener}`, {
        headers: authHeaders(owner),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ total: 2, failed: 1, cost: 3 });
    });
  });
});
