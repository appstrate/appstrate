// SPDX-License-Identifier: Apache-2.0

/**
 * The named conversations: which reply gives an exchange of runs a name, what that name says and to
 * whom, how its person changes it, and what takes it away (what erases a person's data takes theirs:
 * `integration/services/assistant-erase.test.ts`). Two at once:
 * `integration/services/named-conversation-concurrency.test.ts`; the chat's own routes:
 * `packages/module-chat/test/chat-sessions.test.ts`.
 */

import { beforeEach, describe, expect, it, spyOn } from "bun:test";
import { asc, eq, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { touchLaunchingSessionSpaces } from "@appstrate/db/conversation-spaces";
import { chatSessions, chatSessionSpaces, runs } from "@appstrate/db/schema";
import { overrideJwks } from "../../../src/modules/oidc/services/enduser-token.ts";
import { ensureCliClient } from "../../../src/modules/oidc/services/ensure-cli-client.ts";
import { resetOidcGuardsLimiters } from "../../../src/modules/oidc/auth/guards.ts";
import { mintCliToken } from "../../../src/modules/oidc/test/helpers/cli-token.ts";
import {
  applyGeneratedTitle,
  readSessionTitle,
  recordAnswer,
} from "../../../src/services/chat-messages/conversation.ts";
import { readMessageTree } from "../../../src/services/chat-messages/path.ts";
import { setDefaultModel } from "../../../src/services/org-models.ts";
import { getTestApp } from "../../helpers/app.ts";
import { assistantOf, chatHeaders, runHeaders } from "../../helpers/assistant.ts";
import {
  authHeaders,
  createTestContext,
  memberContext,
  memberHolding,
  orgOnlyHeaders,
  type TestContext,
} from "../../helpers/auth.ts";
import { seedAskingTurn, seedTurn } from "../../helpers/conversation-fixtures.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { mcpInstanceDispatchHeaders } from "../../helpers/mcp.ts";
import { seedConversation } from "../../helpers/message-fixtures.ts";
import { registerTestPlatformApp } from "../../helpers/platform-app.ts";
import { flushRedis } from "../../helpers/redis.ts";
import { seedServedAgent } from "../../helpers/responses-api.ts";
import { waitForRunPipelineSettled, waitUntil } from "../../helpers/run-connection-fixtures.ts";
import {
  created,
  runEnded,
  scriptedRuns,
  scriptModel,
  seedScriptedModel,
} from "../../helpers/scripted-model.ts";
import { seedApiKey, seedSchedule, seedSpace, seedSpacePackage } from "../../helpers/seed.ts";

const app = getTestApp();
await registerTestPlatformApp();

type Headers = Record<string, string>;
interface Summary {
  id: string | null;
  title: string | null;
  total: number;
}
type Turn = NonNullable<Parameters<typeof seedTurn>[2]>;

describe("named conversations", () => {
  let ctx: TestContext;
  let agent: string;
  let minute: number;
  scriptedRuns();

  beforeEach(async () => {
    await truncateAll();
    await flushRedis();
    ctx = await createTestContext({ orgSlug: "named" });
    await setDefaultModel(ctx.orgId, await seedScriptedModel(ctx.orgId));
    scriptModel(async () => "Done.");
    agent = await seedServedAgent(ctx, "agent");
    minute = 0;
  });

  /** A finished run of the agent, a minute after the one before; its person wrote `message`. */
  const wrote = (message: string, overrides: Turn = {}) =>
    seedTurn(ctx, agent, {
      messageField: "message",
      input: { message },
      authoredFields: ["message"],
      startedAt: new Date(Date.now() - 3_600_000 + 60_000 * minute++),
      ...overrides,
    });
  /** The same, with a message nobody is known to have written. */
  const given = (message: string, overrides: Turn = {}) =>
    wrote(message, { authoredFields: null, ...overrides });

  /** A schedule that runs the agent as its person. */
  const scheduled = () =>
    seedSchedule({
      packageId: agent,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
    });
  const theirKey = () => ({
    orgId: ctx.orgId,
    spaceId: ctx.defaultSpaceId,
    createdBy: ctx.user.id,
    scopes: ["agents:run", "agents:read", "runs:read"],
  });

  const post = (path: string, body: object, headers: Headers = authHeaders(ctx), env?: object) =>
    app.request(
      path,
      {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
      env,
    );
  const launch = (body: object, headers?: Headers, env?: object) =>
    post(`/api/agents/${agent}/run`, body, headers, env);
  /** The run that replies `message` to the run `to`. */
  const reply = async (to: { id: string }, message = "Go on", headers?: Headers, env?: object) => {
    const body = { input: { message }, previous_response_id: to.id };
    return created(await launch(body, headers, env));
  };
  const answer = (id: string, body: object) => post(`/api/runs/${id}/answer`, body);

  const stored = (which?: SQL) =>
    db.select().from(chatSessions).where(which).orderBy(asc(chatSessions.createdAt));
  const conversationOf = async (id: string, who = ctx) => {
    const res = await app.request(`/api/runs/${id}`, { headers: authHeaders(who) });
    expect(res.status, await res.clone().text()).toBe(200);
    return ((await res.json()) as { conversation: Summary | null }).conversation;
  };
  const rename = (id: string, body: object, headers: Headers = authHeaders(ctx)) =>
    app.request(`/api/conversations/${id}`, {
      method: "PATCH",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  /** The conversations of the person's chat list, by id. */
  const listed = async () => {
    const res = await app.request(`/api/orgs/${ctx.orgId}/chat/sessions`, {
      headers: orgOnlyHeaders(ctx),
    });
    expect(res.status).toBe(200);
    return ((await res.json()) as { data: { id: string }[] }).data.map(({ id }) => id);
  };
  const refusal = async (res: Response) =>
    `${res.status} ${((await res.json()) as { code: string }).code}`;

  describe("the reply that names an exchange", () => {
    it("is its person's from the dashboard, by the words they first wrote", async () => {
      const opener = await wrote("Sort the invoices of November");
      expect(await stored()).toEqual([]);
      const second = await reply(opener, "And those of December");
      const [row, ...others] = await stored();
      expect(others).toEqual([]);
      expect(row).toMatchObject({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        exchangeId: opener.id,
        unlisted: false,
        title: "Sort the invoices of November",
      });
      for (const { id } of [opener, second]) {
        expect(await conversationOf(id)).toMatchObject({
          id: row!.id,
          title: row!.title,
          total: 2,
        });
      }
    });

    const others: [string, () => Promise<Headers>][] = [
      [
        "an API key",
        async () => {
          const { rawKey } = await seedApiKey(theirKey());
          return { Authorization: `Bearer ${rawKey}` };
        },
      ],
      [
        "an MCP token",
        async () => ({
          ...(await mcpInstanceDispatchHeaders(app, ctx)),
          "X-Space-Id": ctx.defaultSpaceId,
        }),
      ],
      [
        "the CLI",
        async () => {
          resetOidcGuardsLimiters();
          overrideJwks(null);
          await ensureCliClient();
          return {
            Authorization: `Bearer ${await mintCliToken(app, ctx)}`,
            "X-Org-Id": ctx.orgId,
            "X-Space-Id": ctx.defaultSpaceId,
          };
        },
      ],
      ["another run of theirs", async () => runHeaders(ctx, (await wrote("Elsewhere")).id)],
      ["a message of their chat", async () => chatHeaders(ctx, await seedConversation(ctx))],
    ];
    it.each(others)(
      "is none of %s, which may neither rename one nor hide it",
      async (_, headersOf) => {
        const headers = await headersOf();
        const first = await wrote("Hello");
        await reply(first, "Go on", headers);
        const isNamed = eq(chatSessions.exchangeId, first.id);
        expect(await stored(isNamed)).toEqual([]);
        // The same exchange, once its person replies: that credential then changes nothing of it.
        await reply(first);
        const [row] = await stored(isNamed);
        await waitForRunPipelineSettled();
        for (const change of [{ title: "Mine" }, { listed: false }]) {
          expect(await refusal(await rename(row!.id, change, headers))).toBe(
            "403 dashboard_session_required",
          );
        }
        expect((await stored(isNamed))[0]).toMatchObject({ title: "Hello", unlisted: false });
      },
    );

    it("is none of the Responses API, even signed in at the dashboard", async () => {
      const first = await wrote("Hello");
      const body = { model: agent, input: "Go on", previous_response_id: first.id };
      const res = await post("/api/responses", body);
      expect(res.status, await res.clone().text()).toBe(200);
      expect(await stored()).toEqual([]);
    });

    it("is none of a launch that continues nothing", async () => {
      await created(await launch({ input: { message: "Hello" } }));
      expect(await stored()).toEqual([]);
    });

    it("may continue a run that another launched through MCP, not a sub-run", async () => {
      const parent = await wrote("Parent");
      const beside = await given("Beside", { originRunId: parent.id });
      await reply(beside);
      expect(await stored()).toMatchObject([{ exchangeId: beside.id }]);
      await reply(await given("Below", { originRunId: parent.id, rootRunId: parent.id }));
      expect(await stored()).toHaveLength(1);
    });

    it("may continue a scheduled run", async () => {
      const { id: scheduleId } = await scheduled();
      await reply(await given("Every morning", { scheduleId }), "And yesterday?");
      expect(await stored()).toMatchObject([{ title: "And yesterday?" }]);
    });

    it("is none to an exchange held through an application's own tools, or from a chat", async () => {
      for (const overrides of [
        { clientTools: [] },
        { originChatSessionId: await seedConversation(ctx) },
        { messageField: null, authoredFields: null },
      ]) {
        const opener = await wrote("Hello", overrides);
        await reply(opener);
        expect(await stored(eq(chatSessions.exchangeId, opener.id))).toEqual([]);
      }
    });

    it("is none to a run of their assistant", async () => {
      const { packageId } = await assistantOf(ctx);
      const opener = await seedTurn(ctx, packageId, {
        messageField: "message",
        input: { message: "Hello" },
        ofAssistant: true,
      });
      const res = await post(`/api/agents/${packageId}/run`, {
        input: { message: "Go on" },
        previous_response_id: opener.id,
      });
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(await stored()).toEqual([]);
    });

    it("cannot be made once the run that opened the exchange is gone", async () => {
      const opener = await wrote("Hello");
      const second = await wrote("Go on", { previous: opener });
      await db.delete(runs).where(eq(runs.id, opener.id));
      const body = { input: { message: "Still there?" }, previous_response_id: second.id };
      expect(await refusal(await launch(body))).toBe("409 previous_run_context_unavailable");
      expect(await stored()).toEqual([]);
    });
  });

  describe("a colleague's run in the exchange", () => {
    let colleague: TestContext;
    beforeEach(async () => {
      colleague = await memberContext(ctx, "admin");
    });

    it("names nothing, nor does the reply of that colleague to their own run", async () => {
      const opener = await wrote("Hello");
      const theirs = await reply(opener, "Let me", authHeaders(colleague));
      await runEnded(theirs.id);
      await reply(theirs, "Again", authHeaders(colleague));
      expect(await stored()).toEqual([]);
    });

    it("leaves the conversation as it was, unlisted or not", async () => {
      const opener = await wrote("Hello");
      await reply(opener);
      await waitForRunPipelineSettled();
      const kept = await db
        .update(chatSessions)
        .set({ unlisted: true, updatedAt: new Date(Date.UTC(2026, 0, 1)) })
        .returning();
      const theirs = await reply(opener, "Let me", authHeaders(colleague));
      await runEnded(theirs.id);
      await reply(theirs, "Again", authHeaders(colleague));
      await waitForRunPipelineSettled();
      expect(await stored()).toEqual(kept);
    });

    it("changes nothing of it when it is a relaunch of its person's, replied to or not", async () => {
      const opener = await wrote("Hello");
      const second = await reply(opener);
      await waitForRunPipelineSettled();
      const kept = await stored();
      const headers = authHeaders(colleague);
      const theirs = await created<{ id: string }>(
        await launch({ rerun_from: second.id }, headers),
      );
      await runEnded(theirs.id);
      await reply(theirs, "Mine", headers);
      await waitForRunPipelineSettled();
      expect(await stored()).toEqual(kept);
      expect(await conversationOf(theirs.id, colleague)).toMatchObject({ id: null, total: 4 });
    });
  });

  describe("the next replies", () => {
    it("move it up, bring it back, and change no name", async () => {
      const opener = await wrote("Hello");
      const second = await reply(opener);
      await runEnded(second.id);
      const [first] = await stored();
      const long = new Date(Date.UTC(2026, 0, 1));
      await db.update(chatSessions).set({ unlisted: true, updatedAt: long });
      await reply(second, "And then?");
      const [row, ...others] = await stored();
      expect(others).toEqual([]);
      expect(row).toMatchObject({ id: first!.id, title: "Hello", unlisted: false });
      expect(row!.updatedAt.getTime()).toBeGreaterThan(long.getTime());
    });

    it("count a relaunch of one, its message changed or not", async () => {
      const opener = await wrote("Hello");
      const second = await wrote("Go on", { previous: opener });
      const relaunches = [
        { rerun_from: second.id },
        { rerun_from: second.id, input: { message: "Otherwise" } },
      ];
      for (const body of relaunches) {
        await created(await launch(body));
        expect(await stored()).toMatchObject([
          { exchangeId: opener.id, title: "Hello", unlisted: false },
        ]);
        await db.update(chatSessions).set({ unlisted: true });
      }
    });

    it("count no relaunch of the run that opened it", async () => {
      const opener = await wrote("Hello");
      await created(await launch({ rerun_from: opener.id }));
      expect(await stored()).toEqual([]);
    });

    it("are followed by the end of the run, which moves it up and tells its person", async () => {
      const gate = Promise.withResolvers<void>();
      scriptModel(async () => {
        await gate.promise;
        return "Done.";
      });
      const statements = spyOn(db, "execute");
      try {
        const run = await reply(await wrote("Hello"));
        const [row] = await stored();
        const long = new Date(Date.UTC(2026, 0, 1));
        await db.update(chatSessions).set({ updatedAt: long });
        const told = () =>
          statements.mock.calls.filter(([query]) => {
            const { sql, params } = new PgDialect().sqlToQuery(query as SQL);
            return sql.includes("chat_session_update") && String(params[0]).includes(row!.id);
          }).length;
        const before = told();
        expect(before).toBe(1);
        gate.resolve();
        await runEnded(run.id);
        await waitUntil("the conversation told", async () => told() > before);
        expect((await stored())[0]!.updatedAt.getTime()).toBeGreaterThan(long.getTime());
      } finally {
        statements.mockRestore();
      }
    });

    it("are followed by a cancellation, which moves it up too", async () => {
      const opener = await wrote("Hello");
      const running = await wrote("Go on", { previous: opener, status: "running" });
      const long = new Date(Date.UTC(2026, 0, 1));
      const named = { id: `chs_${"0".repeat(32)}`, orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
      await db
        .insert(chatSessions)
        .values({ ...named, userId: ctx.user.id, exchangeId: opener.id, updatedAt: long });
      const cancelled = await app.request(`/api/runs/${running.id}/cancel`, {
        method: "POST",
        headers: authHeaders(ctx),
      });
      expect(cancelled.status).toBe(200);
      await waitForRunPipelineSettled();
      expect((await stored())[0]!.updatedAt.getTime()).toBeGreaterThan(long.getTime());
    });
  });

  describe("its name", () => {
    it("is the first message its person wrote, whoever else spoke before", async () => {
      const colleague = await memberContext(ctx, "admin");
      const opener = await given("Set by a schedule");
      const theirs = await wrote("A colleague's", {
        previous: opener,
        userId: colleague.user.id,
      });
      const blank = await wrote("  ", { previous: theirs });
      const mine = await wrote("Mine", { previous: blank });
      await reply(mine, "Later");
      expect(await stored()).toMatchObject([{ title: "Mine" }]);
    });

    it("is the reply itself when they wrote nothing before, cut to its first words", async () => {
      await reply(await given("Hidden"), `Summarize ${"everything ".repeat(30)}`);
      const [row] = await stored();
      expect(row!.title).toStartWith("Summarize everything");
      expect(row!.title!.length).toBeLessThanOrEqual(80);
    });

    it("never holds a value its person did not write", async () => {
      const colleague = await memberContext(ctx, "admin");
      // Relaunched as it was, the message stays its author's: nobody wrote it again.
      const opener = await given("Hidden");
      const theirs = await wrote("A colleague's secret", {
        previous: opener,
        userId: colleague.user.id,
      });
      const replay = await created<{ id: string }>(await launch({ rerun_from: theirs.id }));
      const [row] = await stored();
      expect(row).toMatchObject({ exchangeId: opener.id, title: null });
      // The first words that come later are no name either: it is told by no one but them.
      await runEnded(replay.id);
      await reply(replay, "Now mine");
      expect(await stored()).toMatchObject([{ title: null }]);
      expect(await conversationOf(opener.id)).toMatchObject({ id: row!.id, title: null });
    });

    // The form of a relaunch sends the whole input, what they left as it was included.
    it.each([
      ["a schedule's", async () => ({ scheduleId: (await scheduled()).id })],
      ["a colleague's", async () => ({ userId: (await memberContext(ctx, "admin")).user.id })],
      ["an API key's", async () => ({ apiKeyId: (await seedApiKey(theirKey())).id })],
    ])("is no message of %s run they relaunched from its form", async (_, launchedBy) => {
      const input = { message: "Not theirs", note: "Neither" };
      const source = await given("", { input, ...(await launchedBy()) });
      const relaunch = async (change: object) => {
        const body = { rerun_from: source.id, input: { ...input, ...change } };
        const { id } = await created<{ id: string }>(await launch(body));
        await runEnded(id);
        await reply({ id }, "Now mine");
        const [row] = await stored(eq(chatSessions.exchangeId, id));
        return row!.title;
      };
      expect(await relaunch({})).toBe("Now mine");
      expect(await relaunch({ note: "Mine" })).toBe("Now mine");
      expect(await relaunch({ message: "Reworded" })).toBe("Reworded");
    });

    it("is no message they left at its default", async () => {
      const fields = { message: { type: "string", default: "Sum up the day" } };
      const ready = await seedServedAgent(ctx, "ready", { fields });
      const say = async (message: string, previous?: string) => {
        const body = { input: { message }, previous_response_id: previous };
        const run = await created<{ id: string }>(await post(`/api/agents/${ready}/run`, body));
        await runEnded(run.id);
        return run.id;
      };
      await say("And yesterday?", await say("Sum up the day"));
      expect(await stored()).toMatchObject([{ title: "And yesterday?" }]);
    });

    it("is no value of another type than a text, in a reply or before it", async () => {
      const filed = "appfile://file_0123456789abcdef";
      const fields = { message: { type: "object", properties: { text: { type: "string" } } } };
      const typed = await seedServedAgent(ctx, "typed", { fields });
      const say = (previous: { id: string }, message: object) =>
        post(`/api/agents/${typed}/run`, { input: { message }, previous_response_id: previous.id });
      const opened = (message: unknown, authoredFields: string[] | null) =>
        seedTurn(ctx, typed, { messageField: "message", input: { message }, authoredFields });
      for (const opener of [
        await opened({ text: "Hidden" }, null),
        await opened({ text: "Hello" }, ["message"]),
        await opened(filed, ["message"]),
      ]) {
        await created(await say(opener, { text: "Go on" }));
        expect(await stored(eq(chatSessions.exchangeId, opener.id))).toMatchObject([
          { title: null },
        ]);
      }
    });

    it.each([
      [
        "what they wrote",
        { answers: [{ choices: ["Monthly"], text: "From January" }] },
        "From January",
      ],
      ["nothing, by a choice the agent offered", { answers: [{ choices: ["Monthly"] }] }, null],
      ["nothing, by a question skipped", { skipped: true }, null],
    ])("is, of an answer, %s", async (_, body, title) => {
      const asking = await seedAskingTurn(ctx, agent, { messageField: "message" });
      await created(await answer(asking.id, body));
      expect(await stored()).toMatchObject([{ exchangeId: asking.id, title }]);
    });

    it("is told to its person and to who reads the runs' input, its id to its person alone", async () => {
      const opener = await wrote("Between us");
      await reply(opener);
      const [row] = await stored();
      const reader = await memberContext(ctx, "admin");
      const counting = await memberHolding(ctx, ["runs:read", "runs:read-all"]);
      const lists = ["/api/runs", `/api/orgs/${ctx.orgId}/runs`, `/api/agents/${agent}/runs`];
      for (const [who, says] of [
        [ctx, { id: row!.id, title: "Between us" }],
        [reader, { id: null, title: "Between us" }],
        [counting, { id: null, title: null }],
      ] as const) {
        expect(await conversationOf(opener.id, who)).toMatchObject({ ...says, total: 2 });
        for (const path of who === counting ? lists.slice(0, 2) : lists) {
          const res = await app.request(path, { headers: authHeaders(who) });
          const { data } = (await res.json()) as { data: { conversation: Summary }[] };
          expect(data.map((run) => run.conversation)).toMatchObject([says, says]);
        }
      }
      // An exchange without a name reads as one whose name is kept.
      await db.delete(chatSessions);
      expect(await conversationOf(opener.id)).toMatchObject({ id: null, title: null, total: 2 });
    });
  });

  it.each(["owner", "runner"] as const)(
    "is read by each as they may, held by one: %s",
    async (held) => {
      const person = held === "owner" ? ctx : await memberContext(ctx, "member", "runner");
      const headers = authHeaders(person);
      const opener = await created<{ id: string }>(
        await launch({ input: { message: "Between us" } }, headers),
      );
      await runEnded(opener.id);
      const { id } = await reply(opener, "Go on", headers);
      await runEnded(id);
      await waitForRunPipelineSettled();
      const [row] = await stored();
      const { title } = row!;
      const input = { message: "Go on" };
      const none = { listed: 0, opened: 404, renamed: 404 };
      for (const [who, sees] of [
        [
          person,
          {
            listed: 1,
            opened: 200,
            renamed: 204,
            run: { input, can_message: true, conversation: { id: row!.id, title } },
          },
        ],
        [
          await memberContext(ctx, "admin"),
          { ...none, run: { input, can_message: false, conversation: { id: null, title } } },
        ],
        [
          await memberHolding(ctx, ["runs:read", "runs:read-all"]),
          {
            ...none,
            opened: 403,
            listed: undefined,
            run: { input: null, can_message: false, conversation: { id: null, title: null } },
          },
        ],
        [await memberContext(ctx, "member", "operator"), { ...none, run: { status: 404 } }],
      ] as const) {
        const sessions = `/api/orgs/${ctx.orgId}/chat/sessions`;
        const list = await app.request(sessions, { headers: orgOnlyHeaders(who) });
        const { data } = (await list.json()) as { data?: unknown[] };
        const opened = await app.request(`${sessions}/${row!.id}`, {
          headers: orgOnlyHeaders(who),
        });
        const run = await app.request(`/api/runs/${id}`, { headers: authHeaders(who) });
        const renamed = await rename(row!.id, { title }, authHeaders(who));
        expect({
          listed: data?.length,
          opened: opened.status,
          renamed: renamed.status,
          run: await run.json(),
        }).toMatchObject(sees);
      }
    },
  );

  describe("the search of the run lists", () => {
    const orgRuns = () => `/api/orgs/${ctx.orgId}/runs`;
    const agentRuns = () => `/api/agents/${agent}/runs`;
    /** The runs `path` finds by `q`, latest first; its total says no more. */
    const found = async (q: string, headers = authHeaders(ctx), path = "/api/runs", more = "") => {
      const res = await app.request(`${path}?q=${encodeURIComponent(q)}${more}`, { headers });
      expect(res.status, await res.clone().text()).toBe(200);
      const page = (await res.json()) as { data: { id: string }[]; total: number };
      expect(page.total).toBe(page.data.length);
      return page.data.map(({ id }) => id);
    };
    const counted = async (q: string, who = ctx) => {
      const path = `${orgRuns()}/summary?q=${encodeURIComponent(q)}`;
      const res = await app.request(path, { headers: orgOnlyHeaders(who) });
      expect(res.status).toBe(200);
      return ((await res.json()) as { total: number }).total;
    };

    it("finds every run of an exchange by its name, in every list", async () => {
      const { id: scheduleId } = await scheduled();
      const opener = await wrote("Invoices of November", { scheduleId });
      const second = await reply(opener, "And the others");
      await wrote("Invoices, once");
      const both = [second.id, opener.id];
      for (const path of ["/api/runs", orgRuns(), agentRuns()]) {
        expect(await found("inVOICES", undefined, path)).toEqual(both);
        expect(await found("invoices", undefined, path, "&fold=conversation")).toEqual([second.id]);
        expect(await found("others", undefined, path)).toEqual([]);
      }
      expect(await found("invoices", undefined, `/api/schedules/${scheduleId}/runs`)).toEqual([
        opener.id,
      ]);
      expect(await counted("invoices")).toBe(2);
    });

    it("finds it for who is shown the name, and for nobody else, the total included", async () => {
      const opener = await wrote("Between us");
      const second = await reply(opener);
      const both = [second.id, opener.id];
      const reader = await memberContext(ctx, "admin");
      const counting = await memberHolding(ctx, ["runs:read", "runs:read-all"]);
      const keyOf = async (scopes: string[]) => {
        const { rawKey } = await seedApiKey({
          orgId: ctx.orgId,
          spaceId: ctx.defaultSpaceId,
          createdBy: reader.user.id,
          scopes,
        });
        return { Authorization: `Bearer ${rawKey}` };
      };
      const everyRun = ["runs:read", "runs:read-all"];
      for (const [headers, runs] of [
        [authHeaders(ctx), both],
        [authHeaders(reader), both],
        [await keyOf([...everyRun, "agents:read"]), both],
        [authHeaders(counting), []],
        [await keyOf(everyRun), []],
      ] as const) {
        expect(await found("between", headers)).toEqual([...runs]);
        // They read the runs all the same.
        expect((await found("", headers)).toSorted()).toEqual(both.toSorted());
      }
      for (const [who, total] of [
        [reader, 2],
        [counting, 0],
      ] as const) {
        expect(await found("between", orgOnlyHeaders(who), orgRuns())).toHaveLength(total);
        expect(await counted("between", who)).toBe(total);
      }
    });

    it.each(["operator", "viewer"] as const)(
      "shows no name to a member, %s, with a run of their own in the exchange, nor finds it",
      async (preset) => {
        const colleague = await memberContext(ctx, "member", preset);
        const opener = await wrote("Hello");
        const second = await reply(opener);
        const own = await wrote("Theirs", { previous: opener, userId: colleague.user.id });
        const [row] = await stored();
        expect((await rename(row!.id, { title: "Between us" })).status).toBe(204);

        const { rawKey } = await seedApiKey({
          orgId: ctx.orgId,
          spaceId: ctx.defaultSpaceId,
          createdBy: colleague.user.id,
          scopes: ["runs:read", "agents:read"],
        });
        const nameless = { id: null, title: null, total: 1 };
        for (const headers of [authHeaders(colleague), { Authorization: `Bearer ${rawKey}` }]) {
          const read = (path: string) => app.request(path, { headers });
          expect((await read(`/api/runs/${second.id}`)).status).toBe(404);
          const detail = (await (await read(`/api/runs/${own.id}`)).json()) as {
            input: unknown;
            conversation: Summary;
          };
          expect(detail).toMatchObject({ input: { message: "Theirs" }, conversation: nameless });
          for (const path of ["/api/runs", orgRuns(), agentRuns()]) {
            const { data } = (await (await read(path)).json()) as {
              data: { id: string; conversation: Summary }[];
            };
            expect(data).toMatchObject([{ id: own.id, conversation: nameless }]);
            expect(await found("between", headers, path)).toEqual([]);
          }
        }
        expect(await counted("between", colleague)).toBe(0);
        expect(await counted("between")).toBe(3);
      },
    );

    it("finds nothing by a name beside a run that shows none", async () => {
      const opener = await wrote("Between us");
      const second = await reply(opener);
      await waitForRunPipelineSettled();
      // Of the exchange, only its opener is left: no conversation, hence no name.
      await db.delete(runs).where(eq(runs.id, second.id));
      expect(await stored()).toMatchObject([{ title: "Between us" }]);
      expect(await conversationOf(opener.id)).toBeNull();
      expect(await found("between")).toEqual([]);
      expect(await found("")).toEqual([opener.id]);
    });

    it("leaves an exchange without a name as it was, and takes % and _ as typed", async () => {
      const unnamed = await given("Discount");
      const other = await given("Discount", { previous: unnamed });
      const opener = await wrote("50%_off");
      const second = await reply(opener);
      expect(await found("discount")).toEqual([]);
      expect((await found("")).toSorted()).toEqual(
        [unnamed.id, other.id, opener.id, second.id].toSorted(),
      );
      for (const q of ["%", "_", "50%_"]) {
        expect(await found(q)).toEqual([second.id, opener.id]);
      }
      expect(await found("5%off")).toEqual([]);
      expect(await found("50__off")).toEqual([]);
    });
  });

  describe("PATCH /api/conversations/{id}", () => {
    let id: string;
    let opener: { id: string };
    beforeEach(async () => {
      opener = await wrote("Hello");
      await reply(opener);
      await waitForRunPipelineSettled();
      id = (await stored())[0]!.id;
    });

    it("renames it, and leaves it in its place", async () => {
      const [before] = await stored();
      const res = await rename(id, { title: "  Invoices\u0000 " });
      expect(res.status, await res.clone().text()).toBe(204);
      const [after] = await stored();
      expect(after!.title).toStartWith("Invoices");
      expect(after).toEqual({ ...before!, title: after!.title });
      expect(await conversationOf(opener.id)).toMatchObject({ title: after!.title });
    });

    it("takes it off the chat list and puts it back, in its place, as the next reply does", async () => {
      const [before] = await stored();
      const change = async (body: object) => {
        const res = await rename(id, body);
        expect(res.status, await res.clone().text()).toBe(204);
      };
      expect(await listed()).toEqual([id]);
      await change({ listed: false });
      expect(await listed()).toEqual([]);
      // Renamed, it stays off.
      await change({ title: "Invoices" });
      expect(await listed()).toEqual([]);
      await change({ listed: true, title: "Hello" });
      expect(await listed()).toEqual([id]);
      expect(await stored()).toEqual([before!]);

      await change({ listed: false });
      await reply(opener, "Once more");
      expect(await listed()).toEqual([id]);
    });

    it("takes a title or its place in the list, and nothing else", async () => {
      for (const body of [
        {},
        { listed: "no" },
        { listed: null },
        { title: "" },
        { title: "   " },
        { title: "a".repeat(201) },
      ]) {
        expect(await refusal(await rename(id, body))).toBe("400 validation_failed");
      }
      expect((await rename(id, { title: "a", modelId: "b" })).status).toBe(400);
      expect((await stored())[0]!.title).toBe("Hello");
    });

    it("finds none for a colleague, in another space, nor of the assistant", async () => {
      const colleague = await memberContext(ctx, "admin");
      const elsewhere = await seedSpace({ orgId: ctx.orgId, name: "Elsewhere" });
      const unknown = await rename(`chs_${"f".repeat(32)}`, { title: "Mine" });
      const missing = (await unknown.json()) as { detail: string };
      expect(unknown.status).toBe(404);
      for (const [target, headers] of [
        [id, authHeaders(colleague)],
        [id, { ...authHeaders(ctx), "X-Space-Id": elsewhere.id }],
        [await seedConversation(ctx), authHeaders(ctx)],
      ] as const) {
        const res = await rename(target, { title: "Mine" }, headers);
        expect(res.status).toBe(404);
        expect(((await res.json()) as { detail: string }).detail).toBe(missing.detail);
      }
      expect((await stored()).map((row) => row.title)).not.toContain("Mine");
    });
  });

  describe("goes", () => {
    const remove = async (path: string, headers: Headers = authHeaders(ctx)) => {
      const res = await app.request(path, { method: "DELETE", headers });
      expect(res.status, await res.clone().text()).toBeLessThan(300);
    };
    const settled = async (opener: { id: string }) => {
      await reply(opener);
      await waitForRunPipelineSettled();
    };

    it("with the runs of its agent, and no other", async () => {
      await settled(await wrote("Hello"));
      const other = await seedServedAgent(ctx, "other");
      const kept = await seedTurn(ctx, other, { messageField: "message" });
      const body = { input: { message: "Go on" }, previous_response_id: kept.id };
      await created(await post(`/api/agents/${other}/run`, body));
      const chat = await seedConversation(ctx);
      await waitForRunPipelineSettled();
      await remove(`/api/agents/${agent}/runs`);
      const left = (await stored()).map((row) => row.exchangeId ?? row.id);
      expect(left.toSorted()).toEqual([kept.id, chat].toSorted());
    });

    it("with its space, where the chat's are only detached", async () => {
      const space = await seedSpace({ orgId: ctx.orgId, name: "Second" });
      await seedSpacePackage(space.id, agent);
      const headers = { ...authHeaders(ctx), "X-Space-Id": space.id };
      const opener = await wrote("Hello", { spaceId: space.id });
      const body = { input: { message: "Go on" }, previous_response_id: opener.id };
      await created(await post(`/api/agents/${agent}/run`, body, headers));
      await waitForRunPipelineSettled();
      const chat = await seedConversation(ctx, { spaceId: space.id });
      expect(await stored()).toHaveLength(2);
      await remove(`/api/spaces/${space.id}`, orgOnlyHeaders(ctx));
      expect(await stored()).toMatchObject([{ id: chat, spaceId: null }]);
    });

    it("not with its agent, whose runs stay", async () => {
      const opener = await wrote("Hello");
      await settled(opener);
      await remove(`/api/packages/agents/${agent}`);
      expect(await stored()).toMatchObject([{ exchangeId: opener.id, title: "Hello" }]);
      expect(await conversationOf(opener.id)).toMatchObject({ title: "Hello", total: 2 });
    });
  });

  describe("in the table", () => {
    const named = () => ({
      id: `chs_${crypto.randomUUID().replaceAll("-", "")}`,
      orgId: ctx.orgId,
      userId: ctx.user.id,
      spaceId: ctx.defaultSpaceId,
      exchangeId: `run_${crypto.randomUUID()}`,
    });
    const insert = async (values: Partial<typeof chatSessions.$inferInsert>) => {
      await db.insert(chatSessions).values({ ...named(), ...values });
    };
    /** The constraint the row breaks. */
    const broken = async (values: Partial<typeof chatSessions.$inferInsert>) => {
      const refused = await insert(values).then(
        () => undefined,
        (error: Error) => error,
      );
      return `${refused?.message} ${(refused?.cause as Error | undefined)?.message}`;
    };

    it("holds nothing but a name", async () => {
      await insert({ title: "Hello", unlisted: true });
      const run = await wrote("Hello");
      for (const held of [
        { spaceId: null },
        { restricted: true },
        { headRunId: run.id },
        { modelId: "model" },
        { generation: { temperature: 1 } },
        { lastReadEntryId: 1 },
        { lastAnswerEntryId: 1 },
        { pinnedSkills: ["@named/skill"] },
        { skillDiscovery: false },
        // One of the chat has no place to be taken out of.
        { exchangeId: null, unlisted: true },
      ] as Partial<typeof chatSessions.$inferInsert>[]) {
        expect(await broken(held), JSON.stringify(held)).toContain(
          "chat_sessions_named_holds_nothing",
        );
      }
    });

    it("is no conversation of the assistant to what reads or writes one by its id", async () => {
      const { id } = named();
      await insert({ id, title: "Hello" });
      const other = await seedSpace({ orgId: ctx.orgId, name: "Other" });
      const kept = await stored();
      expect(await readMessageTree(ctx.orgId, id)).toBeNull();
      expect(await readSessionTitle(id)).toBeUndefined();
      expect(await applyGeneratedTitle(id, "Hello", "Generated")).toBe(false);
      await recordAnswer(id, 1);
      await touchLaunchingSessionSpaces(ctx.orgId, id, [other.id]);
      expect(await stored()).toEqual(kept);
      expect(await db.$count(chatSessionSpaces)).toBe(0);
    });

    it("names an exchange once", async () => {
      const exchangeId = "run_once";
      await insert({ exchangeId });
      expect(await broken({ exchangeId })).toContain("uq_chat_sessions_exchange");
    });
  });
});
