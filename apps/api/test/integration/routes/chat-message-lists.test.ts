// SPDX-License-Identifier: Apache-2.0

/**
 * What the platform says of runs leaves the messages of conversations out: lists, counts, the last
 * run, an agent's history, unread marks, notices, events, limits. Each case holds a message beside
 * an ordinary run of the same author, agent and space, newer than it, and expects the run alone.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { createNotifyTriggers } from "@appstrate/db/notify";
import { notifications, runReads, runs } from "@appstrate/db/schema";
import type { AppstrateModule, RunStatusChangeParams } from "@appstrate/core/module";
import { loadModulesFromInstances, resetModules } from "../../../src/lib/modules/module-loader.ts";
import { buildModuleInitContext } from "../../../src/lib/modules/registry.ts";
import { initRealtime } from "../../../src/services/realtime.ts";
import { synthesiseFinalize } from "../../../src/services/run-event-ingestion.ts";
import { initRunLimits, _setRunLimitsForTesting } from "../../../src/services/run-limits.ts";
import {
  createRun,
  getRecentRuns,
  getRunningRunCountForOrg,
  listRecentForActor,
} from "../../../src/services/state/runs.ts";
import { getTestApp } from "../../helpers/app.ts";
import {
  authHeaders,
  createTestContext,
  memberContext,
  orgOnlyHeaders,
  type TestContext,
} from "../../helpers/auth.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { seedConversation, seedMessage } from "../../helpers/message-fixtures.ts";
import { dropNotifyTriggers } from "../../helpers/notify-triggers.ts";
import { seedAgent, seedApiKey, seedRun, seedSpacePackage } from "../../helpers/seed.ts";
import { collectSSEEvents } from "../../helpers/sse.ts";
import { restoreDiscoveredModules } from "../../helpers/test-modules.ts";

const app = getTestApp();
const AGENT = "@lists/assistant";
const LATER = new Date(Date.now() + 60_000);

let ctx: TestContext;
let author: TestContext;
let chatSessionId: string;

const scope = () => ({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId });
const actor = () => ({ type: "user" as const, id: author.user.id });

beforeEach(async () => {
  await truncateAll();
  ctx = await createTestContext({ orgSlug: "lists" });
  author = await memberContext(ctx, "member", "admin");
  await seedAgent({
    id: AGENT,
    orgId: ctx.orgId,
    homeSpaceId: ctx.defaultSpaceId,
    createdBy: author.user.id,
  });
  await seedSpacePackage(ctx.defaultSpaceId, AGENT);
  chatSessionId = await seedConversation(author);
});

type Status = "running" | "success" | "failed";

/** An ordinary run, and a message started after it. */
async function runAndMessage(status: Status = "success") {
  const run = await seedRun({
    packageId: AGENT,
    ...scope(),
    userId: author.user.id,
    status,
    runNumber: 1,
    tokenUsage: { input_tokens: 10, output_tokens: 5 },
  });
  const message = await seedMessage(author, AGENT, chatSessionId, {
    status,
    startedAt: LATER,
    tokenUsage: { input_tokens: 10, output_tokens: 5 },
  });
  return { run: run.id, message: message.id };
}

async function json<T>(path: string, headers: Record<string, string>): Promise<T> {
  const res = await app.request(path, { headers });
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as T;
}

describe("the run lists", () => {
  const lists = (): [string, string][] => [
    ["the space's", "/api/runs"],
    ["the organization's", `/api/orgs/${ctx.orgId}/runs`],
    ["the agent's", `/api/agents/${AGENT}/runs`],
  ];
  /** Each run listed, with the conversation it is a message of. */
  const listed = async (path: string, headers: Record<string, string>) => {
    type Listed = { data: { id: string; message_session_id: string | null }[]; total: number };
    const { data, total } = await json<Listed>(path, headers);
    expect(total).toBe(data.length);
    return data.map((run) => [run.id, run.message_session_id]);
  };

  it("leave messages out, and hold the author's own when asked for them", async () => {
    const ids = await runAndMessage();
    const [run, message] = [
      [ids.run, null],
      [ids.message, chatSessionId],
    ];
    for (const [name, path] of lists()) {
      const inSpace = authHeaders(author);
      expect(await listed(path, inSpace), name).toEqual([run]);
      expect(await listed(`${path}?include_messages=true`, inSpace), name).toEqual([message, run]);
      if (path.startsWith("/api/agents/")) continue;
      expect(await listed(`${path}?include_messages=true&user=me`, inSpace), name).toEqual([
        message,
        run,
      ]);
    }
  });

  it("hold no one else's, asked for or not", async () => {
    const run = [(await runAndMessage()).run, null];
    const key = await seedApiKey({
      ...scope(),
      createdBy: author.user.id,
      scopes: ["runs:read", "runs:read-all"],
    });
    for (const [name, path] of lists()) {
      const asked = `${path}?include_messages=true`;
      expect(await listed(asked, authHeaders(ctx)), `an admin, ${name}`).toEqual([run]);
      if (path.startsWith("/api/orgs/")) continue;
      expect(
        await listed(asked, { Authorization: `Bearer ${key.rawKey}` }),
        `an API key, ${name}`,
      ).toEqual([run]);
    }
  });

  it("fold a chat into its latest message, a conversation from the first one, for its author", async () => {
    const { run, message: first } = await runAndMessage();
    type Listed = { data: { id: string; conversation: { total: number } | null }[]; total: number };
    const rows = async (query: string, who = author) => {
      const { data, total } = await json<Listed>(`/api/runs?${query}`, authHeaders(who));
      expect(total).toBe(data.length);
      return data.map((row) => [row.id, row.conversation?.total ?? null]);
    };
    const asked = "include_messages=true&fold=conversation";
    expect(await rows(asked)).toEqual([
      [first, 1],
      [run, null],
    ]);
    const { id: second } = await seedMessage(author, AGENT, chatSessionId, {
      startedAt: new Date(LATER.getTime() + 60_000),
      previousRunId: first,
      conversationId: first,
    });
    expect(await rows(asked)).toEqual([
      [second, 2],
      [run, null],
    ]);
    expect(await rows(`${asked}&in_conversation=true`)).toEqual([[second, 2]]);
    expect(await rows(`${asked}&in_conversation=false`)).toEqual([[run, null]]);
    expect(await rows(`include_messages=true&conversation_id=${first}`)).toEqual([
      [second, 2],
      [first, 2],
    ]);
    expect(await rows(`${asked}&conversation_id=${first}`, ctx)).toEqual([]);
  });

  it("count in their summary what they list", async () => {
    await runAndMessage();
    const path = `/api/orgs/${ctx.orgId}/runs/summary`;
    const count = async (query: string, who: TestContext) =>
      (await json<{ total: number }>(`${path}${query}`, orgOnlyHeaders(who))).total;
    expect(await count("", author)).toBe(1);
    expect(await count("?include_messages=true", author)).toBe(2);
    expect(await count("?include_messages=true", ctx)).toBe(1);
  });
});

describe("an agent's counts and history", () => {
  it("are its runs' alone", async () => {
    const { run } = await runAndMessage("running");
    const { data } = await json<{ data: { id: string; running_runs: number }[] }>(
      "/api/agents",
      authHeaders(author),
    );
    expect(data.find((agent) => agent.id === AGENT)!.running_runs).toBe(1);
    const detail = await json<{ running_runs: number; last_run: { id: string } | null }>(
      `/api/packages/agents/${AGENT}`,
      authHeaders(author),
    );
    expect(detail.running_runs).toBe(1);
    expect(detail.last_run?.id).toBe(run);
  });

  it("give a run the results of past runs, never of a conversation", async () => {
    const { run } = await runAndMessage();
    const history = await getRecentRuns(scope(), AGENT, actor(), { limit: 10 });
    expect(history.map((entry) => entry.id)).toEqual([run]);
    expect(await listRecentForActor(scope(), actor())).toHaveLength(1);
  });
});

describe("a message that ends", () => {
  let events: RunStatusChangeParams[];

  beforeEach(async () => {
    events = [];
    resetModules();
    const spy: AppstrateModule = {
      manifest: { id: "message-spy", name: "Message spy", version: "1.0.0" },
      async init() {},
      events: { onRunStatusChange: (params) => void events.push(params) },
    };
    await loadModulesFromInstances([spy], buildModuleInitContext());
  });
  afterAll(restoreDiscoveredModules);

  it("marks nothing unread, notifies no one, and says in its event what it is", async () => {
    const { run, message } = await runAndMessage("running");
    for (const id of [run, message]) {
      expect(await synthesiseFinalize(id, { status: "failed" })).toBe(true);
    }
    expect((await db.select({ id: runReads.runId }).from(runReads)).map((r) => r.id)).toEqual([
      run,
    ]);
    expect(await db.select({ id: notifications.id }).from(notifications)).toHaveLength(1);
    expect(
      events
        .filter((event) => event.status === "failed")
        .map((event) => [event.runId, event.messageSessionId]),
    ).toEqual([
      [run, undefined],
      [message, chatSessionId],
    ]);
  });
});

describe("the organization's run limit", () => {
  afterAll(initRunLimits);

  it("counts no message in progress, and still the runs", async () => {
    _setRunLimitsForTesting({ max_concurrent_per_org: 1 });
    const admit = (id: string) =>
      createRun(scope(), {
        id,
        packageId: AGENT,
        actor: null,
        input: null,
        modelId: null,
        inferenceRoute: null,
      });
    await seedMessage(author, AGENT, chatSessionId, { status: "running" });
    expect(await getRunningRunCountForOrg({ orgId: ctx.orgId })).toBe(0);
    await admit("run_beside_message");
    expect(await getRunningRunCountForOrg({ orgId: ctx.orgId })).toBe(1);
    const [admitted] = await db
      .select({ number: runs.runNumber })
      .from(runs)
      .where(eq(runs.id, "run_beside_message"));
    expect(admitted!.number).toBe(1);
    await expect(admit("run_over_cap")).rejects.toMatchObject({
      code: "org_run_concurrency_exceeded",
    });
  });
});

describe("the live streams of runs", () => {
  beforeAll(async () => {
    await initRealtime();
    await createNotifyTriggers(db);
  });
  afterAll(dropNotifyTriggers);

  it("carry no message, to its author neither", async () => {
    const { run, message } = await runAndMessage("running");
    // The fixtures' own frames land before the streams open.
    await Bun.sleep(300);
    const query = `orgId=${ctx.orgId}&spaceId=${ctx.defaultSpaceId}`;
    const streams = await Promise.all(
      [
        `/api/orgs/${ctx.orgId}/realtime`,
        `/api/realtime/runs?${query}`,
        `/api/realtime/agents/${encodeURIComponent(AGENT)}/runs?${query}`,
      ].map(async (path) => {
        const res = await app.request(path, { headers: { Cookie: author.cookie } });
        expect(res.status, path).toBe(200);
        return { path, res };
      }),
    );
    await Bun.sleep(150);
    // The message first: a frame of it would come before the run's, which ends the read.
    for (const id of [message, run]) {
      await db.execute(sql`UPDATE runs SET status = 'success' WHERE id = ${id}`);
    }
    for (const { path, res } of streams) {
      const frames = await collectSSEEvents(res.body!, Infinity, {
        ignoreEvents: ["ping"],
        until: (event) => event.event === "run_update" && event.data.includes(run),
      });
      const told = frames
        .filter((frame) => frame.event.startsWith("run_"))
        .map((frame) => (JSON.parse(frame.data) as { id?: string }).id);
      expect(told, path).toEqual([run]);
    }
  });
});
