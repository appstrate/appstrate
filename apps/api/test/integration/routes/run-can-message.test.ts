// SPDX-License-Identifier: Apache-2.0

/**
 * `can_message` of a run's read: who may go on with its exchange by a message, and with what. Each
 * case is held against what the launch it speaks of answers.
 */

import { beforeEach, describe, expect, it, spyOn } from "bun:test";
import { eq } from "drizzle-orm";
import { orgPackageSettings, runs } from "@appstrate/db/schema";
import { prefixedId } from "@appstrate/db/ids";
import { internalError } from "../../../src/lib/errors.ts";
import { dispatchEnv } from "../../../src/lib/internal-dispatch.ts";
import { setDefaultModel } from "../../../src/services/org-models.ts";
import { activatePackage, deactivatePackage } from "../../../src/services/space-packages.ts";
import { createFailedRun } from "../../../src/services/state/runs.ts";
import { getTestApp } from "../../helpers/app.ts";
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
import { seedConversation, seedMessage } from "../../helpers/message-fixtures.ts";
import { enteringSpace, everyPermission, messageHeaders } from "../../helpers/message-headers.ts";
import { everySession, sessionOf, statementsOf } from "../../helpers/query-plans.ts";
import { inlineAgentManifest } from "../../helpers/run-connection-fixtures.ts";
import { scriptedRuns, scriptModel, seedScriptedModel } from "../../helpers/scripted-model.ts";
import {
  seedAgent,
  seedApiKey,
  seedEndUser,
  seedInlineAgent,
  seedPublishedVersion,
  seedSpace,
  seedSpacePackage,
} from "../../helpers/seed.ts";

const app = getTestApp();
const AGENT = "@messaging/agent";
const FILE = { type: "string", format: "uri", contentMediaType: "application/pdf" };
const NEEDS_TOPIC = { topic: { type: "string" } };

let ctx: TestContext;
const scope = () => ({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId });

/** An agent that requires each of `properties`, and takes no message when `mute`. */
const manifestWith = (properties: Record<string, unknown> = {}, mute = false) => ({
  ...inlineAgentManifest(),
  name: AGENT,
  version: "1.0.0",
  _meta: { "dev.appstrate/interaction": mute ? {} : { message: {} } },
  input: { schema: { type: "object", properties, required: Object.keys(properties) } },
});

/** The agent published at 1.0.0, which every case but a few runs; its draft needs a topic too. */
async function publish({
  properties,
  mute,
  homeSpaceId = ctx.defaultSpaceId,
}: { properties?: Record<string, unknown>; mute?: boolean; homeSpaceId?: string } = {}) {
  await seedAgent({
    id: AGENT,
    orgId: ctx.orgId,
    homeSpaceId,
    createdBy: ctx.user.id,
    draftManifest: manifestWith(NEEDS_TOPIC),
  });
  await seedPublishedVersion(AGENT, "1.0.0", { manifest: manifestWith(properties, mute) });
  await activatePackage({ orgId: ctx.orgId, spaceId: homeSpaceId }, AGENT);
}

type TurnOverrides = NonNullable<Parameters<typeof seedTurn>[2]>;
interface Arranged {
  id: string;
  headers?: Record<string, string>;
  /** What an in-process caller states of itself. */
  env?: object;
  /** The parameters the person gives the launch, beside the message "Go on". */
  gives?: Record<string, unknown>;
}
type Case = [
  name: string,
  arrange: () => Promise<Arranged>,
  /** What the launch answers: the code of its refusal, or 201. */
  launch: string | 201,
];

const turn = (overrides?: TurnOverrides) => seedTurn(ctx, AGENT, overrides);
const asking = (overrides?: TurnOverrides) => seedAskingTurn(ctx, AGENT, overrides);

/** A run of the published agent. */
const ran = (overrides?: TurnOverrides) => async () => {
  await publish();
  return turn(overrides);
};
/** A run of an agent whose version takes `properties`, under what the space and organization set. */
const taking =
  (
    properties: Record<string, unknown>,
    set: {
      space?: { values: object; locked: string[] };
      organization?: Record<string, unknown>;
    } = {},
    run = turn,
  ) =>
  async () => {
    await publish({ properties });
    if (set.space) {
      await seedSpacePackage(ctx.defaultSpaceId, AGENT, { inputSettings: set.space as never });
    }
    if (set.organization) {
      await db
        .insert(orgPackageSettings)
        .values({ orgId: ctx.orgId, packageId: AGENT, inputValues: set.organization });
    }
    return run();
  };
/** What nobody can fill at a launch. */
const LOCKED_EMPTY = { space: { values: { topic: "" }, locked: ["topic"] } };
const givenTopic = (arrange: () => Promise<Arranged>) => async () => ({
  ...(await arrange()),
  gives: { topic: "news" },
});
/** A run of a member who holds `permissions`, read by them. */
const byMemberHolding = (permissions: string[], overrides?: TurnOverrides) => async () => {
  await publish();
  const member = await memberHolding(ctx, permissions);
  const { id } = await turn({ userId: member.user.id, ...overrides });
  return { id, headers: authHeaders(member) };
};

const MAY: Case[] = [
  ["ended", ran(), 201],
  ["that failed", ran({ status: "failed" }), 201],
  // Who may, not when: the launch waits for the end of the run.
  ["not opened yet", ran({ status: "pending", taskStored: false }), "previous_run_not_finished"],
  ["in progress", ran({ status: "running" }), "previous_run_not_finished"],
  [
    "that waits on the caller's own question",
    async () => {
      await publish();
      return asking();
    },
    201,
  ],
  // An answer goes on with a request: it is asked for none of its parameters.
  [
    "that waits on it, whose agent takes no new request",
    taking(NEEDS_TOPIC, LOCKED_EMPTY, asking),
    201,
  ],
  [
    "that continues another",
    async () => {
      await publish();
      return turn({ previous: await turn() });
    },
    201,
  ],
  [
    "that a run the caller reads continued",
    async () => {
      await publish();
      const previous = await turn();
      await turn({ previous });
      return previous;
    },
    201,
  ],
  [
    "whose question a run the caller reads answered",
    async () => {
      await publish();
      const previous = await asking();
      await turn({ previous });
      return previous;
    },
    // A question is answered once: the exchange goes on from the run that answered it.
    "run_already_answered",
  ],
  ["of a member who runs agents and reads none", byMemberHolding(["runs:read", "agents:run"]), 201],
  ["of the draft, by its author", draftTurn, 201],
  [
    "whose parameter has an author's default",
    taking({ topic: { type: "string", default: "news" } }),
    201,
  ],
  [
    "whose parameter the organization fills",
    taking(NEEDS_TOPIC, { organization: { topic: "news" } }),
    201,
  ],
  [
    "whose parameter the space fills and locks",
    taking(NEEDS_TOPIC, { space: { values: { topic: "news" }, locked: ["topic"] } }),
    201,
  ],
  ["whose agent needs another value", taking(NEEDS_TOPIC), "validation_failed"],
  ["whose agent needs another value, given with the message", givenTopic(taking(NEEDS_TOPIC)), 201],
  [
    "whose parameter the space leaves empty",
    givenTopic(taking(NEEDS_TOPIC, { space: { values: { topic: "" }, locked: [] } })),
    201,
  ],
  [
    "whose parameter the organization sets to null",
    givenTopic(taking(NEEDS_TOPIC, { organization: { topic: null } })),
    201,
  ],
  [
    "whose parameter has an empty author's default",
    givenTopic(taking({ topic: { type: "string", default: "" } })),
    201,
  ],
  ["whose agent has a required file", taking({ report: FILE }), 201],
  [
    "whose required file the space locks empty",
    taking({ report: FILE }, { space: { values: {}, locked: ["report"] } }),
    201,
  ],
  [
    "launched by the API key that reads it",
    async () => {
      await publish();
      const { rawKey } = await seedApiKey({
        ...scope(),
        createdBy: ctx.user.id,
        scopes: ["runs:read", "agents:run"],
      });
      return { ...(await turn()), headers: { Authorization: `Bearer ${rawKey}` } };
    },
    201,
  ],
  [
    "of the end-user the request acts as",
    async () => {
      const { headers, endUserId } = await asEndUser();
      return { ...(await turn({ userId: null, endUserId })), headers };
    },
    201,
  ],
];

/** A run of the draft, whose topic the space gives. */
async function draftTurn(overrides?: TurnOverrides) {
  await publish();
  await seedSpacePackage(ctx.defaultSpaceId, AGENT, {
    inputSettings: { values: { topic: "news" }, locked: [] },
  });
  return turn({ versionRef: "draft", ...overrides });
}

/** The headers of a request acting as a new end-user, on the published agent. */
async function asEndUser() {
  await publish();
  const { rawKey } = await seedApiKey({
    ...scope(),
    createdBy: ctx.user.id,
    scopes: ["runs:read", "runs:read-all", "agents:run"],
  });
  const endUser = await seedEndUser(scope());
  return {
    endUserId: endUser.id,
    headers: { Authorization: `Bearer ${rawKey}`, "Appstrate-User": endUser.id },
  };
}

/**
 * Told by the run alone. The launch takes more of them than the message box: whoever reads a run may
 * continue it, but an exchange that is someone else's, or held elsewhere, is not gone on with here.
 */
const RUN_SAYS_NO: Case[] = [
  [
    "of someone else",
    async () => {
      await publish();
      return turn({ userId: (await memberContext(ctx, "member")).user.id });
    },
    201,
  ],
  [
    "of an end-user, for the member who reads it",
    async () => {
      const { endUserId } = await asEndUser();
      return turn({ userId: null, endUserId });
    },
    201,
  ],
  [
    "of a reader who may not run agents",
    byMemberHolding(["runs:read", "agents:read"]),
    "forbidden",
  ],
  [
    "of a deleted agent",
    () => seedTurn(ctx, null as never, { agentName: "Gone" }),
    "agent_not_found",
  ],
  [
    "of an inline definition",
    async () => {
      await publish();
      const agent = await seedInlineAgent({
        orgId: ctx.orgId,
        createdBy: ctx.user.id,
        manifest: manifestWith() as never,
        prompt: "Answer.",
      });
      return seedTurn(ctx, agent);
    },
    "previous_run_agent_mismatch",
  ],
  [
    "executed outside the platform",
    ran({ runOrigin: "remote" }),
    "previous_run_context_unavailable",
  ],
  [
    "launched by a run",
    async () => {
      await publish();
      const root = await turn();
      return turn({ originRunId: root.id, rootRunId: root.id });
    },
    201,
  ],
  [
    "launched by a conversation",
    async () => {
      await publish();
      return turn({ originChatSessionId: await seedConversation(ctx) });
    },
    201,
  ],
  [
    "that is a message of the chat",
    async () => {
      await publish();
      return seedMessage(ctx, AGENT, await seedConversation(ctx), { ofAssistant: false });
    },
    "not_found",
  ],
  ["given an application's own tools", ran({ clientTools: [] }), 201],
  ["of a personal assistant", ran({ ofAssistant: true }), 201],
  [
    "that asked, and whose transcript is gone",
    ran({ status: "input_required", taskStored: false }),
    "previous_run_context_unavailable",
  ],
  [
    "that waits for its person, read by another of their runs",
    async () => {
      await publish();
      const reader = await turn();
      return {
        ...(await asking()),
        env: dispatchEnv({ origin: { runId: reader.id, toolCallId: null } }),
      };
    },
    "run_answer_not_yours",
  ],
  [
    "answered by a run the caller may not read",
    async () => {
      await publish();
      const member = await memberHolding(ctx, ["runs:read", "agents:run"]);
      const previous = await asking({ userId: member.user.id });
      await turn({ previous });
      return { id: previous.id, headers: authHeaders(member) };
    },
    "run_already_answered",
  ],
];

/** A run of an agent that takes no message. */
const mute =
  (run = turn) =>
  async () => {
    await publish({ mute: true });
    return run();
  };

const REFUSED: Case[] = [
  ["whose agent takes no message", mute(), "agent_takes_no_message"],
  [
    "that waits on the caller's own question, whose agent takes no message",
    mute(asking),
    "agent_takes_no_message",
  ],
  [
    "that failed before it opened",
    async () => {
      await publish();
      const id = prefixedId("run");
      const actor = { type: "user", id: ctx.user.id } as const;
      await createFailedRun(scope(), id, AGENT, actor, "Input refused");
      await db.update(runs).set({ versionRef: "1.0.0" }).where(eq(runs.id, id));
      return { id };
    },
    "previous_run_context_unavailable",
  ],
  [
    "whose exchange lost a run",
    async () => {
      await publish();
      const first = await turn();
      const second = await turn({ previous: first });
      const third = await turn({ previous: second });
      await db.delete(runs).where(eq(runs.id, second.id));
      return third;
    },
    "previous_run_context_unavailable",
  ],
  [
    "whose exchange holds a run the caller may not read",
    async () => {
      await publish();
      const member = await memberHolding(ctx, ["runs:read", "agents:run"]);
      const { id } = await turn({ previous: await turn(), userId: member.user.id });
      return { id, headers: authHeaders(member) };
    },
    "previous_run_context_unavailable",
  ],
  [
    "of an agent switched off in the space",
    async () => {
      await publish();
      await deactivatePackage(scope(), AGENT);
      return turn();
    },
    "agent_not_active_in_space",
  ],
  [
    "of an agent no longer placed in the space",
    async () => {
      const elsewhere = await seedSpace({ orgId: ctx.orgId, name: "Elsewhere" });
      await publish({ homeSpaceId: elsewhere.id });
      return turn();
    },
    "agent_not_found",
  ],
  ["whose version is gone", ran({ versionRef: "0.9.0" }), "not_found"],
  [
    "of the draft, by someone who may not write it",
    async () => {
      const member = await memberHolding(ctx, ["runs:read", "agents:read", "agents:run"]);
      const { id } = await draftTurn({ userId: member.user.id });
      return { id, headers: authHeaders(member) };
    },
    "draft_not_writable",
  ],
  [
    "whose parameter the space locks and does not give",
    taking(NEEDS_TOPIC, { space: { values: {}, locked: ["topic"] } }),
    "agent_requires_parameters",
  ],
  [
    "whose parameter the space locks empty",
    taking(NEEDS_TOPIC, LOCKED_EMPTY),
    "agent_requires_parameters",
  ],
];

const pathOf = (id: string) => `/api/runs/${id}`;

/** What the read at `path` says, and the statements it takes once its caches are warm. */
async function read(path: string, { headers = authHeaders(ctx), env }: Omit<Arranged, "id"> = {}) {
  const request = () => app.request(path, { headers }, env);
  await request();
  let response!: Response;
  const statements = await statementsOf(async () => {
    response = await request();
  });
  expect(response.status, await response.clone().text()).toBe(200);
  const { can_message } = (await response.json()) as { can_message: unknown };
  return { can_message, statements };
}

/** The same read of a run given an application's tools, which nothing more is read to judge. */
async function readSettled({ id, ...by }: Arranged) {
  const [run] = await db.select().from(runs).where(eq(runs.id, id));
  await db.update(runs).set({ clientTools: [] }).where(eq(runs.id, id));
  const settled = await read(pathOf(id), by);
  await db.update(runs).set({ clientTools: run!.clientTools }).where(eq(runs.id, id));
  return settled;
}

/** What the launch `can_message` speaks of answers. */
async function launch({ id, headers = authHeaders(ctx), env, gives }: Arranged) {
  const [run] = await db.select().from(runs).where(eq(runs.id, id));
  const response = await app.request(
    `/api/agents/${AGENT}/run?version=${run!.versionRef}`,
    {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        message: { text: "Go on" },
        ...(gives && { input: gives }),
        previous_response_id: id,
      }),
    },
    env,
  );
  return response.status === 201 ? 201 : ((await response.json()) as { code: string }).code;
}

describe("a run's can_message", () => {
  scriptedRuns();

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "messaging" });
    await setDefaultModel(ctx.orgId, await seedScriptedModel(ctx.orgId));
    scriptModel(async () => "Done.");
  });

  describe.each([
    ["is true", MAY, true],
    ["is false, the run alone being read,", RUN_SAYS_NO, false],
    ["is false", REFUSED, false],
  ])("%s for a run", (_, cases, says) => {
    it.each(cases)("%s", async (_name, arrange, answers) => {
      const arranged = await arrange();
      const { can_message, statements } = await read(pathOf(arranged.id), arranged);
      expect(can_message).toBe(says);
      const settled = await readSettled(arranged);
      if (cases === RUN_SAYS_NO) expect(statements).toHaveLength(settled.statements.length);
      else expect(statements.length).toBeGreaterThan(settled.statements.length);
      expect(await launch(arranged)).toBe(answers);
      // The suite waits for every run to end.
      await db.update(runs).set({ status: "failed" }).where(eq(runs.id, arranged.id));
    });
  });

  it.each([
    ["the version that ran", ran(), 5],
    ["the draft", draftTurn, 7],
  ])("costs few statements at %s, and never reads the prompt", async (_, arrange, more) => {
    const { id } = await arrange();
    const { statements } = await read(pathOf(id));
    expect(statements.filter(({ sql }) => sql.includes("draft_content"))).toEqual([]);
    const drafts = statements.filter(({ sql }) => sql.includes("draft_manifest"));
    expect(drafts).toHaveLength(arrange === draftTurn ? 1 : 0);
    const settled = await readSettled({ id });
    expect(statements.length - settled.statements.length).toBeLessThanOrEqual(more);
  });

  it("costs one statement for an agent that takes no message", async () => {
    const { id } = await mute()();
    const { statements } = await read(pathOf(id));
    expect(statements.length - (await readSettled({ id })).statements.length).toBe(1);
  });

  it("turns false once the question is answered, when nobody can make a new request", async () => {
    const asked = await taking(NEEDS_TOPIC, LOCKED_EMPTY, asking)();
    expect((await read(pathOf(asked.id))).can_message).toBe(true);
    expect(await launch(asked)).toBe(201);
    expect((await read(pathOf(asked.id))).can_message).toBe(false);
    const [answered] = await db.select().from(runs).where(eq(runs.previousRunId, asked.id));
    expect((await read(pathOf(answered!.id))).can_message).toBe(false);
  });

  it("brings back no file sent inline in the exchange", async () => {
    await publish();
    const file = "data:text/csv;name=june.csv;base64,YSxi";
    const given = await turn({
      previous: await turn(),
      message: { text: "Hello", files: [] },
      messageAuthored: true,
      input: { report: file },
    });
    const { id } = await turn({ previous: await turn({ previous: given }) });
    const { can_message, statements } = await read(pathOf(id));
    expect(can_message).toBe(true);
    const answers = await Promise.all(
      statements.map((query) =>
        sessionOf(db).prepareQuery(query, undefined, undefined, false).execute(),
      ),
    );
    // Only the walk names a run that is neither the first nor the one before.
    expect(JSON.stringify(answers)).toContain(given.id);
    expect(JSON.stringify(answers)).not.toContain(file);
  });

  it("is judged in the run's space on the read across spaces, and left out of the lists", async () => {
    const { id } = await ran()();
    const across = await app.request(`/api/orgs/${ctx.orgId}/runs/${id}`, {
      headers: orgOnlyHeaders(ctx),
    });
    expect(await across.json()).toMatchObject({ id, can_message: true });
    const list = await app.request("/api/runs", { headers: authHeaders(ctx) });
    const { data } = (await list.json()) as { data: object[] };
    expect(data[0]).not.toHaveProperty("can_message");
  });

  it("is judged there for the draft too, by a credential bound to a set of spaces", async () => {
    const { id } = await draftTurn();
    const headers = messageHeaders(ctx, ctx.orgId, {
      permissions: everyPermission(),
      spaceIds: [ctx.defaultSpaceId],
    });
    const across = await read(`/api/orgs/${ctx.orgId}/runs/${id}`, {
      headers,
      env: enteringSpace(ctx.defaultSpaceId),
    });
    expect(across.can_message).toBe(true);
  });

  it.each([
    ["an unexpected error", new Error("The database is gone")],
    ["an error of the platform", internalError()],
  ])("is not false on %s: the read fails", async (_, error) => {
    const { id } = await ran()();
    const { prepareQuery } = everySession;
    const session = spyOn(everySession, "prepareQuery").mockImplementation(function (
      this: unknown,
      ...args
    ) {
      if (args[0].sql.includes('from "package_versions"')) throw error;
      return prepareQuery.apply(this as never, args) as never;
    });
    try {
      const response = await app.request(pathOf(id), { headers: authHeaders(ctx) });
      expect(response.status).toBe(500);
    } finally {
      session.mockRestore();
    }
  });

  it("is true where the Responses API, which sends no parameter beside a message, still refuses it", async () => {
    const { id } = await taking(NEEDS_TOPIC)();
    expect((await read(pathOf(id))).can_message).toBe(true);
    const before = await db.$count(runs);
    const response = await app.request("/api/responses", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({
        model: `${AGENT}@1.0.0`,
        input: "Go on",
        previous_response_id: id,
      }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { code: "agent_requires_parameters", message: expect.stringContaining("`topic`") },
    });
    expect(await db.$count(runs)).toBe(before);
  });

  it("is on the answer of a cancellation", async () => {
    const { id } = await ran({ status: "running" })();
    const cancelled = await app.request(`/api/runs/${id}/cancel`, {
      method: "POST",
      headers: authHeaders(ctx),
    });
    expect(await cancelled.json()).toMatchObject({ status: "cancelled", can_message: true });
  });
});
