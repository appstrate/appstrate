// SPDX-License-Identifier: Apache-2.0

/**
 * The agent conversations, as their person and an API client observe them: what opens one, what moves
 * it, which runs are its messages, its name, who is told of it, and what takes it away (what erases a
 * person's data takes theirs: `integration/services/assistant-erase.test.ts`). Two writes at once:
 * `integration/services/agent-conversation-concurrency.test.ts`; its signals:
 * `chat-session-signals.test.ts`; the chat's own routes: `packages/module-chat/test/chat-sessions.test.ts`.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { asc, eq, isNotNull } from "drizzle-orm";
import { touchLaunchingSessionSpaces } from "@appstrate/db/conversation-spaces";
import { chatSessions, chatSessionSpaces, packages, runReads, runs } from "@appstrate/db/schema";
import { mintSessionId } from "@appstrate/shared-types/chat/session-id";
import { overrideJwks } from "../../../src/modules/oidc/services/enduser-token.ts";
import { ensureCliClient } from "../../../src/modules/oidc/services/ensure-cli-client.ts";
import { resetOidcGuardsLimiters } from "../../../src/modules/oidc/auth/guards.ts";
import { mintCliToken } from "../../../src/modules/oidc/test/helpers/cli-token.ts";
import { claimMessage } from "../../../src/services/chat-messages/claim.ts";
import { openSession } from "../../../src/services/chat-messages/conversation.ts";
import { deleteConversation } from "../../../src/services/chat-messages/delete.ts";
import { deleteOrganization } from "../../../src/services/organizations.ts";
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
import { messageClaim, seedConversation } from "../../helpers/message-fixtures.ts";
import { registerTestPlatformApp } from "../../helpers/platform-app.ts";
import { flushRedis } from "../../helpers/redis.ts";
import { seedServedAgent } from "../../helpers/responses-api.ts";
import { waitForRunPipelineSettled } from "../../helpers/run-connection-fixtures.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import {
  created,
  runEnded,
  scriptedRuns,
  scriptModel,
  seedScriptedModel,
} from "../../helpers/scripted-model.ts";
import {
  seedAgent,
  seedApiKey,
  seedSchedule,
  seedSpace,
  seedSpacePackage,
  seedUpload,
} from "../../helpers/seed.ts";

const app = getTestApp();
await registerTestPlatformApp();

type Headers = Record<string, string>;
type Turn = NonNullable<Parameters<typeof seedTurn>[2]>;
type Run = { id: string };
interface Listed {
  object: string;
  id: string;
  title: string | null;
  runId: string;
  runNumber: number;
  generating: boolean;
  unread: boolean;
  updatedAt: string;
}

const LONG_AGO = new Date(Date.UTC(2026, 0, 1));

describe("agent conversations", () => {
  let ctx: TestContext;
  let agent: string;
  let minute: number;
  let restoreSystemPackages = () => {};
  scriptedRuns(() => {
    restoreSystemPackages();
    restoreSystemPackages = () => {};
  });

  beforeEach(async () => {
    await truncateAll();
    await flushRedis();
    ctx = await createTestContext({ orgSlug: "talks" });
    await setDefaultModel(ctx.orgId, await seedScriptedModel(ctx.orgId));
    scriptModel(async () => "Done.");
    agent = await seedServedAgent(ctx, "agent");
    minute = 0;
  });

  /** A finished run of the agent, a minute after the one before. */
  const ran = (message = "Hello", overrides: Turn = {}) =>
    seedTurn(ctx, agent, {
      messageField: "message",
      input: { message },
      startedAt: new Date(Date.now() - 3_600_000 + 60_000 * minute++),
      ...overrides,
    });

  const call = (
    method: string,
    path: string,
    body?: object,
    headers: Headers = authHeaders(ctx),
  ): Promise<Response> =>
    Promise.resolve(
      app.request(path, {
        method,
        headers: { ...headers, "Content-Type": "application/json" },
        ...(body && { body: JSON.stringify(body) }),
      }),
    );
  const launch = (body: object, headers?: Headers) =>
    call("POST", `/api/agents/${agent}/run`, body, headers);
  const answer = (id: string, body: object, headers?: Headers) =>
    call("POST", `/api/runs/${id}/answer`, body, headers);
  /** A first message, in the conversation `chat`. */
  const opening = (chat: string, message = "Hello") => ({
    input: { message },
    agent_conversation_id: chat,
  });
  /** The launch that goes on from `to` by `message`, in the conversation `chat` if given. */
  const saying = (to: Run, message: string, chat?: string) => ({
    input: { message },
    previous_response_id: to.id,
    ...(chat && { agent_conversation_id: chat }),
  });
  /** The run a launch created, once it ended. */
  const ended = async (response: Response | Promise<Response>): Promise<Run> => {
    const run = await created(await response);
    await runEnded(run.id);
    await waitForRunPipelineSettled();
    return run;
  };
  const say = (to: Run, message = "Go on", chat?: string, headers?: Headers) =>
    ended(launch(saying(to, message, chat), headers));
  /** A conversation opened from `from`: its id, and its first message. */
  const discuss = async (from: Run, message = "And then?", headers?: Headers) => {
    const chat = mintSessionId();
    return { chat, first: await say(from, message, chat, headers) };
  };
  /** A conversation opened by a first message, its only one. */
  const begin = async (message = "Hello", headers?: Headers) => {
    const chat = mintSessionId();
    return { chat, only: await ended(launch(opening(chat, message), headers)) };
  };
  /** A conversation of the person whose only message is `run`. */
  const conversationOn = async (run: Run & { startedAt: Date }) => {
    const id = mintSessionId();
    await db.insert(chatSessions).values({
      id,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
      exchangeId: run.id,
      headRunId: run.id,
      title: "Hello",
      createdAt: run.startedAt,
    });
    return id;
  };
  /** Refused by `answers`, and neither a run nor a conversation is written. */
  const refused = async (
    res: () => Response | Promise<Response>,
    answers: string,
    read = refusal,
  ) => {
    const before = [await db.$count(runs), await db.select().from(chatSessions)];
    expect(await read(await res())).toBe(answers);
    expect([await db.$count(runs), await db.select().from(chatSessions)]).toEqual(before);
  };
  /** Change the draft of an agent, whose published version stays as it is. */
  const redraft = async (change: Record<string, unknown>, id = agent) => {
    const [row] = await db.select().from(packages).where(eq(packages.id, id));
    const draftManifest = { ...(row!.draftManifest as Record<string, unknown>), ...change };
    await db.update(packages).set({ draftManifest }).where(eq(packages.id, id));
  };
  const settings = (values: Record<string, unknown>, locked: string[]) =>
    seedSpacePackage(ctx.defaultSpaceId, agent, { inputSettings: { values, locked } });

  const stored = () =>
    db
      .select()
      .from(chatSessions)
      .where(isNotNull(chatSessions.exchangeId))
      .orderBy(asc(chatSessions.createdAt));
  const heads = async () =>
    Object.fromEntries((await stored()).map(({ id, headRunId }) => [id, headRunId]));
  const refusal = async (res: Response) =>
    `${res.status} ${((await res.json()) as { code: string }).code}`;
  /** The field a refusal names. */
  const refusedField = async (res: Response) => {
    const { param, errors } = (await res.json()) as {
      param?: string;
      errors?: { field: string }[];
    };
    return `${res.status} ${param ?? errors?.[0]?.field}`;
  };
  /** Its code, and the field it names. */
  const refusalOn = async (res: Response) => {
    const { code, param } = (await res.json()) as { code: string; param?: string };
    return `${res.status} ${code} ${param}`;
  };
  /** The conversation a run says it is a message of. */
  const messageOf = async (run: Run, headers: Headers = authHeaders(ctx)) => {
    const res = await call("GET", `/api/runs/${run.id}`, undefined, headers);
    expect(res.status, await res.clone().text()).toBe(200);
    return ((await res.json()) as { agent_conversation_id: string | null }).agent_conversation_id;
  };
  const sessions = () => `/api/orgs/${ctx.orgId}/chat/sessions`;
  const listed = async (who = ctx, query = "") => {
    const res = await call("GET", `${sessions()}${query}`, undefined, orgOnlyHeaders(who));
    expect(res.status, await res.clone().text()).toBe(200);
    return ((await res.json()) as { data: Listed[] }).data;
  };

  const apiKey = async (): Promise<Headers> => {
    const { rawKey } = await seedApiKey({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      scopes: ["agents:run", "agents:read", "agents:write", "runs:read"],
    });
    return { Authorization: `Bearer ${rawKey}` };
  };
  /** The credentials that act for the person without them at the dashboard. */
  const others: [string, () => Promise<Headers>][] = [
    ["an API key", apiKey],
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
    ["another run of theirs", async () => runHeaders(ctx, (await ran("Elsewhere")).id)],
    ["a message of their chat", async () => chatHeaders(ctx, await seedConversation(ctx))],
  ];

  describe("nothing opens one but a message sent in it", () => {
    it("not a launch, a reply, a relaunch nor an answer from the dashboard", async () => {
      const first = await ended(launch({ input: { message: "Hello" } }));
      await say(first);
      await ended(launch({ rerun_from: first.id }));
      const asking = await seedAskingTurn(ctx, agent, { messageField: "message" });
      await ended(answer(asking.id, { skipped: true }));
      expect(await stored()).toEqual([]);
      expect(await listed()).toEqual([]);
    });

    it("not the Responses API, even signed in at the dashboard, which moves none either", async () => {
      const { chat, first } = await discuss(await ran());
      const body = { model: agent, input: "Go on", previous_response_id: first.id };
      const res = await call("POST", "/api/responses", body);
      expect(res.status, await res.clone().text()).toBe(200);
      expect(await heads()).toEqual({ [chat]: first.id });
      const named = await call("POST", "/api/responses", { ...body, agent_conversation_id: chat });
      expect(named.status).toBe(400);
    });

    it.each(others)("not %s, which may name none and moves none", async (_, headersOf) => {
      const headers = await headersOf();
      const { chat, first } = await discuss(await ran());
      await say(first, "Elsewhere", undefined, headers);
      expect(await heads()).toEqual({ [chat]: first.id });
      // Nor is it told of it.
      expect(await messageOf(first, headers)).toBeNull();

      const asking = await seedAskingTurn(ctx, agent, { messageField: "message" });
      const count = await db.$count(runs);
      for (const id of [chat, mintSessionId()]) {
        for (const body of [
          opening(id),
          saying(first, "Go on", id),
          { rerun_from: first.id, agent_conversation_id: id },
        ]) {
          expect(await refusal(await launch(body, headers))).toBe("403 dashboard_session_required");
        }
        // Whoever may not answer is told so first.
        const answered = await answer(
          asking.id,
          { skipped: true, agent_conversation_id: id },
          headers,
        );
        expect(answered.status).toBe(403);
      }
      expect(await db.$count(runs)).toBe(count);
      expect(await heads()).toEqual({ [chat]: first.id });
    });
  });

  describe("agent_conversation_id", () => {
    it("opens the conversation on this message, whoever launched the run it starts from", async () => {
      const { id: scheduleId } = await seedSchedule({
        packageId: agent,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
      });
      const from = await ran("Every morning", { scheduleId });
      const { chat, first } = await discuss(from, "And yesterday?");
      const [row, ...more] = await stored();
      expect(more).toEqual([]);
      const run = await runEnded(first.id);
      expect(row).toMatchObject({
        id: chat,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        exchangeId: from.id,
        headRunId: first.id,
        title: "And yesterday?",
        createdAt: run.startedAt,
      });
    });

    it("moves it to each message sent in it, by a text or an answer", async () => {
      const { chat, first } = await discuss(await ran());
      const second = await say(first, "And next?", chat);
      expect(await heads()).toEqual({ [chat]: second.id });
      const asking = await seedAskingTurn(ctx, agent, {
        messageField: "message",
        previous: { id: second.id, exchangeId: (await stored())[0]!.exchangeId },
      });
      await db.update(chatSessions).set({ headRunId: asking.id });
      const third = await ended(answer(asking.id, { skipped: true, agent_conversation_id: chat }));
      expect(await heads()).toEqual({ [chat]: third.id });
      expect((await stored())[0]!.title).toBe("And then?");
    });

    it("opens one by an answer too", async () => {
      const asking = await seedAskingTurn(ctx, agent, { messageField: "message" });
      const chat = mintSessionId();
      const run = await ended(answer(asking.id, { skipped: true, agent_conversation_id: chat }));
      expect(await heads()).toEqual({ [chat]: run.id });
    });

    it("is refused when the conversation ends on another run, whatever its exchange", async () => {
      const from = await ran();
      const { chat, first } = await discuss(from);
      const second = await say(first, "And next?", chat);
      const elsewhere = await ran("Another exchange");
      for (const body of [
        ...[from, first, elsewhere].map((earlier) => saying(earlier, "Otherwise", chat)),
        ...[from, first, elsewhere].map((earlier) => ({
          rerun_from: earlier.id,
          agent_conversation_id: chat,
        })),
        opening(chat),
      ]) {
        await refused(() => launch(body), "409 chat_head_moved");
      }
      expect(await heads()).toEqual({ [chat]: second.id });
    });

    it("is unknown when it is anything else's, and nothing is launched", async () => {
      const colleague = await memberContext(ctx, "admin");
      const theirs = await discuss(await ran("Theirs", { userId: colleague.user.id }), "Mine", {
        ...authHeaders(colleague),
      });
      const space = await seedSpace({ orgId: ctx.orgId, name: "Second" });
      await seedSpacePackage(space.id, agent);
      const there = await begin("There", { ...authHeaders(ctx), "X-Space-Id": space.id });
      const outsider = await createTestContext({ orgSlug: "outside" });
      const from = await ran();
      const details = new Set<string>();
      for (const chat of [
        theirs.chat,
        there.chat,
        await seedConversation(ctx),
        await seedConversation(outsider),
      ]) {
        for (const body of [
          opening(chat),
          saying(from, "Go on", chat),
          { rerun_from: from.id, agent_conversation_id: chat },
        ]) {
          await refused(
            () => launch(body),
            "404 not_found",
            async (res) => {
              details.add(((await res.clone().json()) as { detail: string }).detail);
              return refusal(res);
            },
          );
        }
      }
      expect(details.size).toBe(1);
    });

    it("goes, after a run, with one that takes the caller's messages", async () => {
      const chat = mintSessionId();
      const from = await ran();
      const colleagues = await ran("Hello", {
        userId: (await memberContext(ctx, "admin")).user.id,
      });
      const malformed = saying(from, "Go on", "chs_short");
      await refused(() => launch(malformed), "400 agent_conversation_id", refusedField);
      for (const body of [
        saying(colleagues, "Go on", chat),
        saying(await ran("Hello", { messageField: null }), "Go on", chat),
        saying(await ran("Hello", { clientTools: [] }), "Go on", chat),
        saying(await ran("Hello", { originChatSessionId: await seedConversation(ctx) }), "a", chat),
        saying(await ran("Hello", { originRunId: from.id, rootRunId: from.id }), "Go on", chat),
      ]) {
        const why = "400 invalid_request agent_conversation_id";
        await refused(() => launch(body), why, refusalOn);
      }
      expect(await stored()).toEqual([]);
    });

    it("is taken by no inline launch, nor by the answer to one", async () => {
      const chat = mintSessionId();
      const manifest = { name: "@inline/asks", version: "0.0.0", type: "agent" };
      const inline = { manifest, prompt: "Hi", agent_conversation_id: chat };
      const launched = await call("POST", "/api/runs/inline", inline);
      expect(launched.status).toBe(400);
      expect(await launched.text()).toContain("agent_conversation_id");
      const shadow = `@inline/r-${crypto.randomUUID()}`;
      await seedAgent({ id: shadow, orgId: ctx.orgId, ephemeral: true });
      const asking = await seedAskingTurn(ctx, shadow, { versionRef: "draft" });
      const body = { skipped: true, agent_conversation_id: chat };
      expect(await refusedField(await answer(asking.id, body))).toBe("400 agent_conversation_id");
      expect(await refusal(await answer(asking.id, body, await apiKey()))).toBe(
        "403 dashboard_session_required",
      );
      expect(await stored()).toEqual([]);
    });

    it("needs the permissions of the chat in the space", async () => {
      const launching = ["agents:run", "agents:read", "runs:read"];
      const without = await memberHolding(ctx, launching);
      const reading = await memberHolding(ctx, [...launching, "chat:read", "mcp:read"]);
      const writing = await memberHolding(ctx, [
        ...launching,
        "chat:read",
        "mcp:read",
        "chat:write",
      ]);
      for (const [who, allowed] of [
        [without, false],
        [reading, false],
        [writing, true],
      ] as const) {
        const from = await ran("Hello", { userId: who.user.id });
        for (const body of [saying(from, "Go on", mintSessionId()), opening(mintSessionId())]) {
          const res = await launch(body, authHeaders(who));
          expect(res.status, await res.clone().text()).toBe(allowed ? 201 : 403);
        }
      }
      await waitForRunPipelineSettled();
      const { id: userId } = writing.user;
      expect(await stored()).toMatchObject([{ userId }, { userId }]);
    });

    it("needs the right to read one's runs, which the next message asks for", async () => {
      const who = await memberHolding(ctx, ["agents:run", "chat:read", "chat:write", "mcp:read"]);
      await refused(
        () => launch(opening(mintSessionId()), authHeaders(who)),
        "403 Insufficient permissions: runs:read required",
        async (res) => `${res.status} ${((await res.json()) as { detail: string }).detail}`,
      );
    });

    it("sent twice alike, opens one conversation and launches one run", async () => {
      const from = await ran();
      const chat = mintSessionId();
      const replies = await Promise.all([1, 2].map(() => launch(saying(from, "And then?", chat))));
      expect(replies.map((res) => res.status).toSorted()).toEqual([201, 409]);
      expect(await refusal(replies.find((res) => res.status === 409)!)).toBe("409 chat_head_moved");
      expect(await db.$count(runs, eq(runs.previousRunId, from.id))).toBe(1);
      expect(await stored()).toHaveLength(1);
      await waitForRunPipelineSettled();
    });
  });

  describe("a first message", () => {
    it("opens the conversation, whose exchange and last message are its run", async () => {
      const { chat, only } = await begin("Sum up the week");
      const run = await runEnded(only.id);
      expect(run).toMatchObject({ previousRunId: null, exchangeId: null });
      const [row, ...more] = await stored();
      expect(more).toEqual([]);
      expect(row).toMatchObject({
        id: chat,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        exchangeId: only.id,
        headRunId: only.id,
        title: "Sum up the week",
        createdAt: run.startedAt,
      });
      expect(await listed()).toMatchObject([
        { id: chat, title: "Sum up the week", runId: only.id, generating: false, unread: true },
      ]);
      expect((await call("PUT", `/api/runs/${only.id}/read`)).status).toBe(204);
      expect(await listed()).toMatchObject([{ id: chat, unread: false }]);
    });

    it("is a message of the conversation, before and after a second one", async () => {
      const { chat, only } = await begin();
      expect(await messageOf(only)).toBe(chat);
      expect(await messageOf(only, authHeaders(await memberContext(ctx, "admin")))).toBeNull();
      const second = await say(only, "And next?", chat);
      expect(await heads()).toEqual({ [chat]: second.id });
      expect((await stored())[0]!.exchangeId).toBe(only.id);
      expect(await messageOf(only)).toBe(chat);
      expect(await messageOf(second)).toBe(chat);
      // Another conversation starts from it, and does not take it.
      const { first } = await discuss(only, "Otherwise");
      expect(await messageOf(only)).toBe(chat);
      expect(await messageOf(first)).not.toBe(chat);
    });

    it("sent twice alike, launches one run", async () => {
      const chat = mintSessionId();
      const replies = await Promise.all([1, 2].map(() => launch(opening(chat))));
      expect(replies.map((res) => res.status).toSorted()).toEqual([201, 409]);
      expect(await refusal(replies.find((res) => res.status === 409)!)).toBe("409 chat_head_moved");
      const [run, ...more] = await db.select({ id: runs.id }).from(runs);
      expect(more).toEqual([]);
      expect(await stored()).toMatchObject([{ id: chat, exchangeId: run!.id, headRunId: run!.id }]);
      await waitForRunPipelineSettled();
    });

    it.each([
      ["no message field", () => redraft({ _meta: {} })],
      ["its message locked by the space", () => settings({ message: "Hello" }, ["message"])],
      [
        "a required field the space locks empty",
        async () => {
          await redraft({
            input: {
              schema: {
                type: "object",
                properties: { message: { type: "string" }, topic: { type: "string" } },
                required: ["topic"],
              },
            },
          });
          await settings({}, ["topic"]);
        },
      ],
    ])("is refused by an agent with %s, at the version launched", async (_, arrange) => {
      await arrange();
      const path = `/api/agents/${agent}/run?version=draft`;
      await refused(
        () => call("POST", path, opening(mintSessionId())),
        "400 agent_takes_no_message agent_conversation_id",
        refusalOn,
      );
    });

    it("is judged on the version launched, not on the draft", async () => {
      await redraft({ _meta: {} });
      const { chat, only } = await begin();
      expect(await heads()).toEqual({ [chat]: only.id });
    });

    it("is refused by a personal assistant", async () => {
      restoreSystemPackages = await installRuntimeBoundSystemPackages();
      const { packageId, scope } = await assistantOf(ctx);
      await redraft(
        { _meta: { "dev.appstrate/interaction": { message_field: "message" } } },
        packageId,
      );
      const headers = { ...authHeaders(ctx), "X-Space-Id": scope.spaceId };
      const path = `/api/agents/${packageId}/run?version=draft`;
      await refused(
        () => call("POST", path, opening(mintSessionId()), headers),
        "400 agent_takes_no_message agent_conversation_id",
        refusalOn,
      );
    });

    it("keeps the launch's own refusals", async () => {
      const send = (id = agent) => call("POST", `/api/agents/${id}/run`, opening(mintSessionId()));
      const unpublished = `@${ctx.org.slug}/unpublished`;
      await seedAgent({ id: unpublished, orgId: ctx.orgId, homeSpaceId: ctx.defaultSpaceId });
      await seedSpacePackage(ctx.defaultSpaceId, unpublished);
      await refused(() => send(unpublished), "404 no_published_version");

      const fields = { message: { type: "string" }, topic: { type: "string" } };
      const schema = { type: "object", properties: fields, required: ["topic"] };
      // Said before the message it does not take either.
      const broken = await seedServedAgent(ctx, "broken", {
        _meta: {},
        dependencies: { skills: { "@talks/none": "^1.0.0" } },
      });
      await refused(() => send(broken), "400 missing_skill");
      const topical = await seedServedAgent(ctx, "topical", {
        input: { schema },
        _meta: { "dev.appstrate/interaction": { message_field: "message" } },
      });
      await refused(() => send(topical), "400 validation_failed");

      await seedSpacePackage(ctx.defaultSpaceId, agent, { enabled: false });
      await refused(() => send(), "404 agent_not_active_in_space");
      const elsewhere = await seedSpace({ orgId: ctx.orgId, name: "Second" });
      const moved = await seedServedAgent(ctx, "moved", { spaceId: elsewhere.id });
      await refused(() => send(moved), "404 agent_not_found");
      await refused(() => send(`@${ctx.org.slug}/deleted`), "404 agent_not_found");
    });
  });

  describe("a message after a run, on an agent that takes none any more", () => {
    const sendDraft = (body: object) =>
      call("POST", `/api/agents/${agent}/run?version=draft`, body);

    it.each([
      ["whose message field was removed", () => redraft({ _meta: {} }), { message: "Go on" }],
      ["whose message the space locks", () => settings({ message: "Hi" }, ["message"]), {}],
    ])("%s, leaves the conversation, or is refused with one", async (_, arrange, input) => {
      const chat = mintSessionId();
      const only = await ended(sendDraft(opening(chat)));
      await arrange();
      const next = { previous_response_id: only.id, input };
      for (const id of [chat, mintSessionId()]) {
        await refused(
          () => sendDraft({ ...next, agent_conversation_id: id }),
          "400 agent_takes_no_message agent_conversation_id",
          refusalOn,
        );
      }
      await ended(sendDraft(next));
      expect(await heads()).toEqual({ [chat]: only.id });
    });

    it("an answer too", async () => {
      const asking = await seedAskingTurn(ctx, agent, { messageField: "message" });
      const chat = await conversationOn(asking);
      await settings({ message: "Hi" }, ["message"]);
      for (const id of [chat, mintSessionId()]) {
        await refused(
          () => answer(asking.id, { skipped: true, agent_conversation_id: id }),
          "400 agent_takes_no_message agent_conversation_id",
          refusalOn,
        );
      }
      await ended(answer(asking.id, { skipped: true }));
      expect(await heads()).toEqual({ [chat]: asking.id });
    });
  });

  describe("a relaunch", () => {
    const relaunch = (run: Run, body: object = {}, headers?: Headers) =>
      launch({ rerun_from: run.id, ...body }, headers);
    const naming = (chat: string) => ({ agent_conversation_id: chat });
    const relaunchDraft = (run: Run, body: object = {}) =>
      call("POST", `/api/agents/${agent}/run?version=draft`, { rerun_from: run.id, ...body });
    const place = async () => {
      const [row, ...more] = await stored();
      expect(more).toEqual([]);
      return { id: row!.id, exchange: row!.exchangeId, last: row!.headRunId, title: row!.title };
    };

    it.each([
      ["a run that worked", {}],
      ["one that failed while working", { status: "failed" }],
      ["one that failed before it started", { status: "failed", taskStored: false }],
    ] as [string, Turn][])(
      "of an only message, %s, takes the conversation to its exchange",
      async (_, overrides) => {
        const only = await ran("Hello", overrides);
        const chat = await conversationOn(only);
        const again = await ended(relaunch(only));
        const at = (run: Run) => ({ id: chat, exchange: run.id, last: run.id, title: "Hello" });
        expect(await place()).toEqual(at(again));
        expect(await messageOf(again)).toBe(chat);
        expect(await messageOf(only)).toBeNull();
        const reworded = await ended(relaunch(again, { input: { message: "Otherwise" } }));
        expect(await place()).toEqual(at(reworded));

        const next = await say(reworded, "And next?", chat);
        expect(await place()).toEqual({ ...at(reworded), last: next.id });
        expect(await messageOf(reworded)).toBe(chat);
        // A page left open before the move, on another exchange, is told of it.
        await refused(() => launch(saying(again, "Late", chat)), "409 chat_head_moved");
        await refused(() => relaunch(only, naming(chat)), "409 chat_head_moved");
        // The first message is no longer the last one, and the next keeps its exchange.
        await ended(relaunch(reworded));
        expect(await place()).toEqual({ ...at(reworded), last: next.id });
        const nextAgain = await ended(relaunch(next));
        expect(await place()).toEqual({ ...at(reworded), last: nextAgain.id });
      },
    );

    it("moves the conversation it names, first message or not", async () => {
      const { chat, only } = await begin();
      const again = await ended(relaunch(only, naming(chat)));
      expect(await place()).toMatchObject({ id: chat, exchange: again.id, last: again.id });
      const next = await say(again, "And next?", chat);
      const nextAgain = await ended(relaunch(next, naming(chat)));
      expect(await place()).toMatchObject({ id: chat, exchange: again.id, last: nextAgain.id });
    });

    it("sent twice alike with the conversation, launches one run", async () => {
      const { chat, only } = await begin();
      const count = await db.$count(runs);
      const replies = await Promise.all([1, 2].map(() => relaunch(only, naming(chat))));
      expect(replies.map((res) => res.status).toSorted()).toEqual([201, 409]);
      expect(await refusal(replies.find((res) => res.status === 409)!)).toBe("409 chat_head_moved");
      expect(await db.$count(runs)).toBe(count + 1);
      await waitForRunPipelineSettled();
    });

    it("opens none under an id no conversation has", async () => {
      const from = await ran();
      await refused(() => relaunch(from, naming(mintSessionId())), "404 not_found");
    });

    it.each([
      ["whose message field was removed", () => redraft({ _meta: {} })],
      ["whose message the space locks", () => settings({ message: "Hello" }, ["message"])],
    ])(
      "on an agent %s leaves the conversation, and is refused when it names it",
      async (_, arrange) => {
        const { chat, only } = await begin();
        await arrange();
        await refused(
          () => relaunchDraft(only, naming(chat)),
          "400 agent_takes_no_message agent_conversation_id",
          refusalOn,
        );
        await ended(relaunchDraft(only));
        expect(await heads()).toEqual({ [chat]: only.id });
      },
    );

    it("of a later message, on a draft that takes none any more, leaves it too", async () => {
      const { chat, only } = await begin();
      const next = await say(only, "And next?", chat);
      await redraft({ _meta: {} });
      await refused(
        () => relaunchDraft(next, naming(chat)),
        "400 agent_takes_no_message agent_conversation_id",
        refusalOn,
      );
      await ended(relaunchDraft(next));
      expect(await heads()).toEqual({ [chat]: next.id });
    });

    it("by a colleague moves none", async () => {
      const { chat, only } = await begin();
      const colleague = authHeaders(await memberContext(ctx, "admin"));
      await ended(relaunch(only, {}, colleague));
      await refused(() => relaunch(only, naming(chat), colleague), "404 not_found");
      expect(await heads()).toEqual({ [chat]: only.id });
    });

    it.each(others)("by %s moves none", async (_, headersOf) => {
      const { chat, only } = await begin();
      await ended(relaunch(only, {}, await headersOf()));
      expect(await heads()).toEqual({ [chat]: only.id });
    });
  });

  describe("from the page of a run", () => {
    it("a reply, an answer and a relaunch of the last message move the conversation", async () => {
      const { chat, first } = await discuss(await ran());
      const replied = await say(first, "From the Studio");
      expect(await heads()).toEqual({ [chat]: replied.id });

      const relaunched = await ended(launch({ rerun_from: replied.id }));
      expect(await heads()).toEqual({ [chat]: relaunched.id });
      const reworded = await ended(
        launch({ rerun_from: relaunched.id, input: { message: "Otherwise" } }),
      );
      expect(await heads()).toEqual({ [chat]: reworded.id });

      const asking = await seedAskingTurn(ctx, agent, {
        messageField: "message",
        previous: { id: reworded.id, exchangeId: (await stored())[0]!.exchangeId },
      });
      await db.update(chatSessions).set({ headRunId: asking.id });
      const answered = await ended(answer(asking.id, { skipped: true }));
      expect(await heads()).toEqual({ [chat]: answered.id });
      expect(await stored()).toHaveLength(1);
    });

    it("what goes on from an earlier run moves none", async () => {
      const from = await ran();
      const { chat, first } = await discuss(from);
      const second = await say(first, "And next?", chat);
      await say(first, "Otherwise");
      await say(from, "From the start");
      await ended(launch({ rerun_from: first.id }));
      expect(await heads()).toEqual({ [chat]: second.id });
    });

    it("a colleague's reply or relaunch moves none, nor gives them one", async () => {
      const { chat, first } = await discuss(await ran());
      const colleague = authHeaders(await memberContext(ctx, "admin"));
      await say(first, "Let me", undefined, colleague);
      await ended(launch({ rerun_from: first.id }, colleague));
      expect(await heads()).toEqual({ [chat]: first.id });
    });

    it("moves its last activity, as the end of its last message does", async () => {
      const { chat, first } = await discuss(await ran());
      await db.update(chatSessions).set({ updatedAt: LONG_AGO });
      const gate = Promise.withResolvers<void>();
      scriptModel(async () => {
        await gate.promise;
        return "Done.";
      });
      const activity = async () => (await stored())[0]!.updatedAt.getTime();
      const second = await created(await launch(saying(first, "Go on")));
      expect(await activity()).toBeGreaterThan(LONG_AGO.getTime());
      expect(await listed()).toMatchObject([{ id: chat, runId: second.id, generating: true }]);

      await db.update(chatSessions).set({ updatedAt: LONG_AGO });
      gate.resolve();
      await runEnded(second.id);
      await waitForRunPipelineSettled();
      expect(await activity()).toBeGreaterThan(LONG_AGO.getTime());
      expect(await listed()).toMatchObject([{ id: chat, runId: second.id, generating: false }]);
    });

    it("the end of another run of the exchange moves no activity", async () => {
      const from = await ran();
      await discuss(from);
      await db.update(chatSessions).set({ updatedAt: LONG_AGO });
      await say(from, "Beside");
      expect((await stored())[0]!.updatedAt).toEqual(LONG_AGO);
    });
  });

  describe("several from one run", () => {
    it("keep each its name, its branch and its last message", async () => {
      const from = await ran();
      const one = await discuss(from, "One");
      const two = await discuss(from, "Two");
      const beside = await say(from, "Three");
      const oneNext = await say(one.first, "One again", one.chat);
      // A conversation may start from a message of another one.
      const three = await discuss(one.first, "From one");
      const four = await discuss(beside, "From three");
      expect(await heads()).toEqual({
        [one.chat]: oneNext.id,
        [two.chat]: two.first.id,
        [three.chat]: three.first.id,
        [four.chat]: four.first.id,
      });
      expect((await stored()).map((row) => row.title)).toEqual([
        "One",
        "Two",
        "From one",
        "From three",
      ]);
      for (const [run, chat] of [
        [from, null],
        [beside, null],
        [one.first, one.chat],
        [oneNext, one.chat],
        [two.first, two.chat],
        [three.first, three.chat],
        [four.first, four.chat],
      ] as const) {
        expect(await messageOf(run)).toBe(chat);
      }
      // Relaunched, a last message leaves its place to the new run.
      const again = await ended(launch({ rerun_from: two.first.id }));
      expect(await messageOf(again)).toBe(two.chat);
      expect(await messageOf(two.first)).toBeNull();
    });

    it("a run read beside others says nothing of it", async () => {
      const { first } = await discuss(await ran());
      const res = await call("GET", "/api/runs?limit=1");
      const { data } = (await res.json()) as { data: object[] };
      expect(data).toMatchObject([{ id: first.id }]);
      expect(data[0]).not.toHaveProperty("agent_conversation_id");
    });
  });

  describe("its name", () => {
    const titleOf = async (chat: string) => (await stored()).find((row) => row.id === chat)!.title;

    it("is its first message, cut, and no later one's", async () => {
      const { chat, first } = await discuss(
        await ran("Not mine"),
        `Summarize ${"everything ".repeat(30)}`,
      );
      const title = await titleOf(chat);
      expect(title).toStartWith("Summarize everything");
      expect(title!.length).toBeLessThanOrEqual(80);
      await say(first, "Later", chat);
      expect(await titleOf(chat)).toBe(title);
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
      const chat = mintSessionId();
      await ended(answer(asking.id, { ...body, agent_conversation_id: chat }));
      expect(await titleOf(chat)).toBe(title);
    });

    it("is none for a message left at the agent's default, or of another type than a text", async () => {
      const text = { type: "string", default: "Sum up the day" };
      const open = { type: ["string", "object"] };
      for (const [name, message, value] of [
        ["ready", text, "Sum up the day"],
        ["typed", open, { text: "Hello" }],
      ] as const) {
        const id = await seedServedAgent(ctx, name, { fields: { message } });
        const from = await seedTurn(ctx, id, { messageField: "message" });
        const chat = mintSessionId();
        const body = { ...saying(from, "", chat), input: { message: value } };
        await ended(call("POST", `/api/agents/${id}/run`, body));
        expect(await titleOf(chat)).toBeNull();
      }
    });

    it("is the text of its first message, none when that is files alone", async () => {
      const interaction = { message_field: "message", message: { attachments: true } };
      const id = await seedServedAgent(ctx, "messaged", {
        _meta: { "dev.appstrate/interaction": interaction },
      });
      const attached = await seedUpload(ctx, { name: "notes.txt", text: "My notes" });
      for (const [message, title] of [
        [{ text: "sum up the week\n", files: [attached] }, "Sum up the week"],
        [{ files: [attached] }, null],
      ] as const) {
        const chat = mintSessionId();
        const body = { message, agent_conversation_id: chat };
        await ended(call("POST", `/api/agents/${id}/run`, body));
        expect(await titleOf(chat)).toBe(title);
      }
    });

    it("is changed by its person alone, and keeps its place in the list", async () => {
      const older = await discuss(await ran());
      const newer = await discuss(await ran());
      const before = await stored();
      const rename = (id: string, body: object, who = ctx) =>
        call("PATCH", `${sessions()}/${id}`, body, orgOnlyHeaders(who));
      expect((await rename(older.chat, { title: "Invoices" })).status).toBe(204);
      expect(await stored()).toEqual(
        before.map((row) => (row.id === older.chat ? { ...row, title: "Invoices" } : row)),
      );
      expect((await listed()).map((row) => row.id)).toEqual([newer.chat, older.chat]);
      expect((await listed(ctx, "?q=invoi")).map((row) => row.id)).toEqual([older.chat]);

      const colleague = await memberContext(ctx, "admin");
      expect((await rename(older.chat, { title: "Mine" }, colleague)).status).toBe(404);
      expect(await titleOf(older.chat)).toBe("Invoices");
    });
  });

  it("is told to its person alone: neither its id, its name nor itself to another reader", async () => {
    const from = await ran();
    const { chat, first } = await discuss(from, "Between us");
    await call("PATCH", `${sessions()}/${chat}`, { title: "Secret name" }, orgOnlyHeaders(ctx));
    const reader = await memberContext(ctx, "admin");
    expect(await listed(reader)).toEqual([]);
    for (const method of ["GET", "DELETE"]) {
      const res = await call(method, `${sessions()}/${chat}`, undefined, orgOnlyHeaders(reader));
      expect(res.status).toBe(404);
    }
    expect(await messageOf(first, authHeaders(reader))).toBeNull();
    // No run says the name, not even to its person.
    for (const who of [ctx, reader]) {
      for (const path of ["/api/runs", `/api/orgs/${ctx.orgId}/runs`, `/api/runs/${first.id}`]) {
        const text = await (await call("GET", path, undefined, authHeaders(who))).text();
        expect(text).not.toContain("Secret name");
      }
      const found = await call("GET", "/api/runs?q=secret", undefined, authHeaders(who));
      expect(((await found.json()) as { data: unknown[] }).data).toEqual([]);
    }
    expect(await stored()).toMatchObject([{ id: chat, title: "Secret name" }]);
  });

  it("goes with the right to read its runs or the chat, and comes back with it", async () => {
    const holding = async (permissions: string[]) => {
      const who = await memberHolding(ctx, permissions);
      const from = await ran("Hello", { userId: who.user.id });
      const last = await ran("Go on", { userId: who.user.id, previous: from });
      const chat = mintSessionId();
      await db.insert(chatSessions).values({
        id: chat,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: who.user.id,
        exchangeId: from.id,
        headRunId: last.id,
        title: "Invoices",
        createdAt: last.startedAt,
      });
      return { who, chat, last };
    };
    const chatting = ["chat:read", "chat:write", "mcp:read"];
    const both = await holding([...chatting, "runs:read"]);
    expect((await listed(both.who)).map((row) => row.id)).toEqual([both.chat]);
    expect(await messageOf(both.last, authHeaders(both.who))).toBe(both.chat);

    const runless = await holding(chatting);
    expect(await listed(runless.who)).toEqual([]);
    expect(await listed(runless.who, "?q=invoices")).toEqual([]);
    const headers = orgOnlyHeaders(runless.who);
    const one = `${sessions()}/${runless.chat}`;
    expect(
      (await call("GET", `${sessions()}?startingAfter=${runless.chat}`, undefined, headers)).status,
    ).toBe(400);
    expect((await call("GET", one, undefined, headers)).status).toBe(404);
    expect((await call("PATCH", one, { title: "Mine" }, headers)).status).toBe(404);
    expect((await call("DELETE", one, undefined, headers)).status).toBe(404);

    const chatless = await holding(["runs:read"]);
    expect(await messageOf(chatless.last, authHeaders(chatless.who))).toBeNull();
  });

  it("is unread as its last message is", async () => {
    const { chat, first } = await discuss(await ran());
    const unread = async () => (await listed()).map((row) => [row.id, row.unread]);
    expect(await unread()).toEqual([[chat, true]]);
    const read = await call("PUT", `/api/runs/${first.id}/read`);
    expect(read.status).toBeLessThan(300);
    expect(await unread()).toEqual([[chat, false]]);
    // Another unread run of the exchange is none of its business.
    await say(first, "Beside", undefined, authHeaders(await memberContext(ctx, "admin")));
    await ended(launch({ rerun_from: (await stored())[0]!.exchangeId! }));
    expect(await unread()).toEqual([[chat, false]]);
  });

  describe("two opened from one report", () => {
    const unread = async () => {
      const res = await call("GET", "/api/runs?unread=true");
      return new Set(((await res.json()) as { data: Run[] }).data.map(({ id }) => id));
    };
    const read = async (run: Run) =>
      expect((await call("PUT", `/api/runs/${run.id}/read`)).status).toBe(204);
    const scene = async () => {
      const report = await ended(launch({ input: { message: "The report" } }));
      const one = await discuss(report, "One");
      const two = await discuss(report, "Two");
      return { report, one, two };
    };

    it("keep each its unread answer, when the other one's ends or is opened", async () => {
      const { one, two } = await scene();
      const dots = async () =>
        Object.fromEntries((await listed()).map((row) => [row.id, row.unread]));
      expect(await dots()).toEqual({ [one.chat]: true, [two.chat]: true });
      const next = await say(two.first, "And then?", two.chat);
      expect(await dots()).toEqual({ [one.chat]: true, [two.chat]: true });
      expect(await unread()).toEqual(new Set([one.first.id, next.id]));
      await read(next);
      expect(await dots()).toEqual({ [one.chat]: true, [two.chat]: false });
      await read(one.first);
      expect(await unread()).toEqual(new Set());
    });

    it("are read with what they follow: their earlier messages and the report", async () => {
      const { report, one, two } = await scene();
      const last = await say(one.first, "And then?", one.chat);
      await db.update(runReads).set({ readAt: null });
      expect(await unread()).toEqual(new Set([report.id, one.first.id, last.id, two.first.id]));
      await read(last);
      expect(await unread()).toEqual(new Set([two.first.id]));
    });

    it("are told apart by the end of a run an API key launched too", async () => {
      const { one, two } = await scene();
      const byKey = await say(one.first, "And then?", undefined, await apiKey());
      expect(await unread()).toEqual(new Set([byKey.id, two.first.id]));
    });
  });

  describe("goes", () => {
    const remove = async (path: string, headers: Headers = authHeaders(ctx)) => {
      const res = await call("DELETE", path, undefined, headers);
      expect(res.status, await res.clone().text()).toBeLessThan(300);
    };

    it("alone when it is taken out of the chat, its runs left where they are", async () => {
      const from = await ran();
      const { chat, first } = await discuss(from);
      const count = await db.$count(runs);
      await remove(`${sessions()}/${chat}`, orgOnlyHeaders(ctx));
      expect(await stored()).toEqual([]);
      expect(await db.$count(runs)).toBe(count);
      expect(await messageOf(first)).toBeNull();
      // A later reply brings none back.
      await say(first);
      expect(await stored()).toEqual([]);
    });

    it("with the runs of its agent, and no other", async () => {
      await discuss(await ran());
      const other = await seedServedAgent(ctx, "other");
      const from = await seedTurn(ctx, other, { messageField: "message" });
      const kept = mintSessionId();
      await ended(call("POST", `/api/agents/${other}/run`, saying(from, "Go on", kept)));
      await remove(`/api/agents/${agent}/runs`);
      expect((await stored()).map((row) => row.id)).toEqual([kept]);
    });

    it("with its space, where the assistant's are only detached", async () => {
      const space = await seedSpace({ orgId: ctx.orgId, name: "Second" });
      await seedSpacePackage(space.id, agent);
      const headers = { ...authHeaders(ctx), "X-Space-Id": space.id };
      await discuss(await ran("Hello", { spaceId: space.id }), "Go on", headers);
      const assistants = await seedConversation(ctx, { spaceId: space.id });
      expect(await db.$count(chatSessions)).toBe(2);
      await remove(`/api/spaces/${space.id}`, orgOnlyHeaders(ctx));
      expect(await db.select().from(chatSessions)).toMatchObject([
        { id: assistants, spaceId: null },
      ]);
    });

    it("with its organization", async () => {
      await discuss(await ran());
      await deleteOrganization(ctx.orgId);
      expect(await db.$count(chatSessions)).toBe(0);
      expect(await db.$count(runs)).toBe(0);
    });

    it("not with its agent, which it goes on naming as a run does", async () => {
      const { chat, first } = await discuss(await ran());
      expect(await listed()).toMatchObject([{ agent: { packageId: agent } }]);
      await remove(`/api/packages/agents/${agent}`);
      const { agentName } = await runEnded(first.id);
      expect(await listed()).toMatchObject([
        {
          object: "agent_conversation",
          id: chat,
          runId: first.id,
          agent: { packageId: null, display_name: agentName, icon: null, color: null },
        },
      ]);
      expect(await messageOf(first)).toBe(chat);
    });
  });

  describe("and the assistant", () => {
    it("whose runs open none", async () => {
      const { packageId, scope } = await assistantOf(ctx);
      const from = await seedTurn(ctx, packageId, {
        messageField: "message",
        input: { message: "Hello" },
        ofAssistant: true,
        spaceId: scope.spaceId,
        versionRef: "draft",
      });
      const body = saying(from, "Go on", mintSessionId());
      const headers = { ...authHeaders(ctx), "X-Space-Id": scope.spaceId };
      const res = await call("POST", `/api/agents/${packageId}/run`, body, headers);
      expect(await refusedField(res)).toBe("400 agent_conversation_id");
      expect(await stored()).toEqual([]);
    });

    it("whose services find no conversation under its id", async () => {
      const { chat } = await discuss(await ran());
      const kept = await stored();
      const other = await seedSpace({ orgId: ctx.orgId, name: "Other" });
      const opened = openSession(chat, ctx.orgId, ctx.user.id, [ctx.defaultSpaceId]);
      expect(await opened.catch((err) => err.status)).toBe(404);
      const read = { spaceId: ctx.defaultSpaceId, restricted: false, headRunId: null };
      const claim = messageClaim(await assistantOf(ctx), { chatSessionId: chat, read });
      expect(await claimMessage(claim)).toEqual({ claimed: false, reason: "moved" });
      await deleteConversation(ctx.orgId, chat);
      await touchLaunchingSessionSpaces(ctx.orgId, chat, [other.id]);
      expect(await stored()).toEqual(kept);
      expect(await db.$count(chatSessionSpaces)).toBe(0);
    });

    it("whose model, skills, limit and read marks the database refuses it", async () => {
      const { chat } = await discuss(await ran());
      const change = async (set: Partial<typeof chatSessions.$inferInsert>) => {
        const refused = await db
          .update(chatSessions)
          .set(set)
          .where(eq(chatSessions.id, chat))
          .then(
            () => undefined,
            (error: Error) => error,
          );
        return String((refused?.cause as Error | undefined)?.message);
      };
      const held: Partial<typeof chatSessions.$inferInsert>[] = [
        { spaceId: null },
        { headRunId: null },
        { restricted: true },
        { modelId: "model" },
        { generation: { temperature: 1 } },
        { lastReadEntryId: 1 },
        { lastAnswerEntryId: 1 },
        { pinnedSkills: ["@talks/skill"] },
        { skillDiscovery: false },
      ];
      for (const set of held) {
        expect(await change(set), JSON.stringify(set)).toContain(
          "chat_sessions_agent_holds_nothing",
        );
      }
    });
  });
});
