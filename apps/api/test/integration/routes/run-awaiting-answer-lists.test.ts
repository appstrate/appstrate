// SPDX-License-Identifier: Apache-2.0

/**
 * `awaiting_answer=me` on every run list and on their summary: the runs that wait for the caller,
 * folded, paged and counted as any other filter. Which runs those are, over the whole truth table:
 * `services/awaiting-answer.test.ts`.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import type { runs } from "@appstrate/db/schema";
import { getTestApp } from "../../helpers/app.ts";
import {
  authHeaders,
  createTestContext,
  memberContext,
  type TestContext,
} from "../../helpers/auth.ts";
import { truncateAll } from "../../helpers/db.ts";
import { seedConversation, seedMessage } from "../../helpers/message-fixtures.ts";
import { walkLinkPages } from "../../helpers/pagination.ts";
import {
  seedAgent,
  seedApiKey,
  seedEndUser,
  seedRun,
  seedSchedule,
  seedSpace,
} from "../../helpers/seed.ts";

const app = getTestApp();
const AGENT = "@awaitlists/agent";
const FILTER = "awaiting_answer=me";

type Row = Partial<typeof runs.$inferInsert>;
interface Page {
  data: { id: string }[];
  total: number;
  hasMore: boolean;
}

describe("awaiting_answer=me", () => {
  let owner: TestContext;
  let member: TestContext;
  let scheduleId: string;
  let minute: number;
  /** The four lists: what each takes beside this filter is not the same. */
  let lists: string[];

  beforeEach(async () => {
    await truncateAll();
    owner = await createTestContext({ orgSlug: "awaitlists" });
    member = await memberContext(owner, "member", "operator");
    await seedAgent({ id: AGENT, orgId: owner.orgId, homeSpaceId: owner.defaultSpaceId });
    const schedule = await seedSchedule({
      packageId: AGENT,
      orgId: owner.orgId,
      spaceId: owner.defaultSpaceId,
      userId: member.user.id,
    });
    scheduleId = schedule.id;
    minute = 0;
    lists = [
      "/api/runs",
      `/api/orgs/${owner.orgId}/runs`,
      `/api/agents/${AGENT}/runs`,
      `/api/schedules/${scheduleId}/runs`,
    ];
  });

  /** A run of the member's schedule that asked, a minute after the one before. */
  const ask = async (row: Row = {}) =>
    (
      await seedRun({
        packageId: AGENT,
        orgId: owner.orgId,
        spaceId: owner.defaultSpaceId,
        userId: member.user.id,
        scheduleId,
        status: "input_required",
        startedAt: new Date(Date.UTC(2026, 11, 1, 10, minute++)),
        ...row,
      })
    ).id;
  const reply = (opener: string, row: Row = {}) =>
    ask({ conversationId: opener, previousRunId: opener, ...row });

  async function get<T = Page>(path: string, headers = authHeaders(member)): Promise<T> {
    const response = await app.request(path, { headers });
    expect(response.status, path).toBe(200);
    return (await response.json()) as T;
  }
  const idsOf = (page: Page) => page.data.map(({ id }) => id);

  it("keeps the caller's own waiting runs, on every list, whatever else they read", async () => {
    const waiting = await ask();
    await ask({ status: "success" });
    await ask({ status: "cancelled" });
    await reply(await ask(), { status: "success" });
    const theirs = await ask({ userId: owner.user.id });
    await ask({ rootRunId: waiting, originRunId: waiting });
    await ask({ originChatSessionId: await seedConversation(member) });
    await ask({ userId: null });
    for (const path of lists) {
      const page = await get(`${path}?${FILTER}`);
      expect({ path, ids: idsOf(page), total: page.total }).toEqual({
        path,
        ids: [waiting],
        total: 1,
      });
      // Reads every run, and is waited for by one.
      const read = await get(`${path}?${FILTER}`, authHeaders(owner));
      expect({ path, ids: idsOf(read) }).toEqual({ path, ids: [theirs] });
    }
    const messages = `/api/runs?${FILTER}&include_messages=true`;
    await seedMessage(member, null, await seedConversation(member), { status: "input_required" });
    expect(idsOf(await get(messages))).toEqual([waiting]);
  });

  it("combines with the other filters, and is none when empty", async () => {
    const waiting = await ask();
    const done = await ask({ status: "success" });
    expect(idsOf(await get(`/api/runs?${FILTER}&status=success`))).toEqual([]);
    expect(idsOf(await get(`/api/runs?${FILTER}&conversation_id=${waiting}`))).toEqual([waiting]);
    for (const path of lists) {
      expect(idsOf(await get(`${path}?awaiting_answer=`))).toEqual([done, waiting]);
    }
  });

  it("refuses any other value", async () => {
    for (const path of [...lists, `/api/orgs/${owner.orgId}/runs/summary`]) {
      const response = await app.request(`${path}?awaiting_answer=true`, {
        headers: authHeaders(member),
      });
      expect({ path, status: response.status }).toEqual({ path, status: 400 });
      expect(await response.json()).toMatchObject({ param: "awaiting_answer" });
    }
  });

  it("folds: one row per conversation, its latest run that waits", async () => {
    const opener = await ask({ status: "success" });
    await reply(opener);
    const branch = await reply(opener);
    await reply(opener, { status: "success" });
    const alone = await ask();
    for (const path of lists) {
      const page = await get(`${path}?${FILTER}&fold=conversation`);
      expect({ path, ids: idsOf(page), total: page.total }).toEqual({
        path,
        ids: [alone, branch],
        total: 2,
      });
    }
  });

  it("holds its pages and its total, folded or not", async () => {
    const waiting: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      waiting.unshift(await ask());
      await ask({ status: "success" });
    }
    for (const path of lists) {
      for (const fold of ["", "&fold=conversation"]) {
        const first = await get(`${path}?${FILTER}${fold}&limit=2`);
        expect({ path, total: first.total, more: first.hasMore }).toEqual({
          path,
          total: 5,
          more: true,
        });
        const pages = await walkLinkPages<Page>(
          app,
          `${path}?${FILTER}${fold}&limit=2`,
          authHeaders(member),
        );
        expect({ path, ids: pages.flatMap(idsOf) }).toEqual({ path, ids: waiting });
      }
    }
  });

  it("filters the summary, over the spaces the caller reaches", async () => {
    const elsewhere = await seedSpace({ orgId: owner.orgId });
    await ask({ userId: owner.user.id });
    await ask({ userId: owner.user.id, spaceId: elsewhere.id });
    await ask({ userId: owner.user.id, status: "success" });
    const across = `/api/orgs/${owner.orgId}/runs`;
    const summary = await get<{ total: number }>(`${across}/summary?${FILTER}`, authHeaders(owner));
    expect(summary.total).toBe(2);
    expect((await get(`${across}?${FILTER}`, authHeaders(owner))).total).toBe(2);
    expect((await get(`/api/runs?${FILTER}`, authHeaders(owner))).total).toBe(1);
  });

  it("is the end-user's own when an API key names one", async () => {
    const place = { orgId: owner.orgId, spaceId: owner.defaultSpaceId };
    const endUser = await seedEndUser(place);
    const stranger = await seedEndUser(place);
    const key = await seedApiKey({ ...place, createdBy: owner.user.id, scopes: ["runs:read"] });
    const waiting = await ask({ userId: null, endUserId: endUser.id });
    const own = await ask({ userId: owner.user.id });
    const headers = (id?: string): Record<string, string> => ({
      Authorization: `Bearer ${key.rawKey}`,
      "X-Space-Id": owner.defaultSpaceId,
      ...(id ? { "Appstrate-User": id } : {}),
    });
    expect(idsOf(await get(`/api/runs?${FILTER}`, headers(endUser.id)))).toEqual([waiting]);
    expect(idsOf(await get(`/api/runs?${FILTER}`, headers(stranger.id)))).toEqual([]);
    expect(idsOf(await get(`/api/runs?${FILTER}`, headers()))).toEqual([own]);
  });
});
