// SPDX-License-Identifier: Apache-2.0

/** `can_message` of a run's read: who may go on with its exchange by a text alone, and with what. */

import { beforeEach, describe, expect, it, spyOn } from "bun:test";
import { orgPackageSettings } from "@appstrate/db/schema";
import { activatePackage, deactivatePackage } from "../../../src/services/space-packages.ts";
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
import { inlineAgentManifest } from "../../helpers/run-connection-fixtures.ts";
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

const manifestWith = (properties: Record<string, unknown> = {}) => ({
  ...inlineAgentManifest(),
  name: AGENT,
  version: "1.0.0",
  input: {
    schema: {
      type: "object",
      properties: { message: { type: "string" }, ...properties },
      required: ["message", ...Object.keys(properties).filter((name) => name !== "message")],
    },
  },
});

/** The agent published at 1.0.0, which every case but a few runs; its draft needs a topic too. */
async function publish(properties?: Record<string, unknown>, homeSpaceId = ctx.defaultSpaceId) {
  await seedAgent({
    id: AGENT,
    orgId: ctx.orgId,
    homeSpaceId,
    createdBy: ctx.user.id,
    draftManifest: manifestWith(NEEDS_TOPIC),
  });
  await seedPublishedVersion(AGENT, "1.0.0", { manifest: manifestWith(properties) });
  await activatePackage({ orgId: ctx.orgId, spaceId: homeSpaceId }, AGENT);
}

type TurnOverrides = NonNullable<Parameters<typeof seedTurn>[2]>;
type Case = [
  name: string,
  arrange: () => Promise<{ id: string; headers?: Record<string, string> }>,
];

const TALKED = { messageField: "message" };
const turn = (overrides?: TurnOverrides) => seedTurn(ctx, AGENT, { ...TALKED, ...overrides });
const asking = (overrides?: TurnOverrides) =>
  seedAskingTurn(ctx, AGENT, { ...TALKED, ...overrides });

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
  ) =>
  async () => {
    await publish(properties);
    if (set.space) {
      await seedSpacePackage(ctx.defaultSpaceId, AGENT, { inputSettings: set.space as never });
    }
    if (set.organization) {
      await db
        .insert(orgPackageSettings)
        .values({ orgId: ctx.orgId, packageId: AGENT, inputValues: set.organization });
    }
    return turn();
  };
/** A run of a member who holds `permissions`, read by them. */
const byMemberHolding = (permissions: string[], overrides?: TurnOverrides) => async () => {
  await publish();
  const member = await memberHolding(ctx, permissions);
  const { id } = await turn({ userId: member.user.id, ...overrides });
  return { id, headers: authHeaders(member) };
};

const MAY: Case[] = [
  ["ended", ran()],
  ["that failed", ran({ status: "failed" })],
  ["not started yet", ran({ status: "pending" })],
  ["in progress", ran({ status: "running" })],
  [
    "that waits on the caller's own question",
    async () => {
      await publish();
      return asking();
    },
  ],
  [
    "that a run the caller reads continued",
    async () => {
      await publish();
      const previous = await turn();
      await turn({ previous });
      return previous;
    },
  ],
  [
    "whose question a run the caller reads answered",
    async () => {
      await publish();
      const previous = await asking();
      await turn({ previous });
      return previous;
    },
  ],
  ["of a member who runs agents and reads none", byMemberHolding(["runs:read", "agents:run"])],
  [
    "of the draft, by its author",
    async () => {
      await publish();
      await seedSpacePackage(ctx.defaultSpaceId, AGENT, {
        inputSettings: { values: { topic: "news" }, locked: [] },
      });
      return turn({ versionRef: "draft" });
    },
  ],
  [
    "whose other field has an author's default",
    taking({ topic: { type: "string", default: "news" } }),
  ],
  [
    "whose other field the organization fills",
    taking(NEEDS_TOPIC, { organization: { topic: "news" } }),
  ],
  [
    "whose other field the space fills and locks",
    taking(NEEDS_TOPIC, { space: { values: { topic: "news" }, locked: ["topic"] } }),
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
  ],
  [
    "of the end-user the request acts as",
    async () => {
      const { headers, endUserId } = await asEndUser();
      return { ...(await turn({ userId: null, endUserId })), headers };
    },
  ],
];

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

/** Told by the run alone: nothing is read of its agent. */
const RUN_SAYS_NO: Case[] = [
  [
    "of someone else",
    async () => {
      await publish();
      return turn({ userId: (await memberContext(ctx, "member")).user.id });
    },
  ],
  [
    "of an end-user, for the member who reads it",
    async () => {
      const { endUserId } = await asEndUser();
      return turn({ userId: null, endUserId });
    },
  ],
  ["of a reader who may not run agents", byMemberHolding(["runs:read", "agents:read"])],
  ["that names no message field", ran({ messageField: null })],
  ["of a deleted agent", () => seedTurn(ctx, null as never, { ...TALKED, agentName: "Gone" })],
  [
    "of an inline definition",
    async () => {
      const agent = await seedInlineAgent({
        orgId: ctx.orgId,
        createdBy: ctx.user.id,
        manifest: manifestWith() as never,
        prompt: "Answer.",
      });
      return seedTurn(ctx, agent, { ...TALKED, versionRef: "draft" });
    },
  ],
  ["executed outside the platform", ran({ runOrigin: "remote" })],
  [
    "launched by a run",
    async () => {
      await publish();
      const root = await turn();
      return turn({ originRunId: root.id, rootRunId: root.id });
    },
  ],
  [
    "launched by a conversation",
    async () => {
      await publish();
      return turn({ originChatSessionId: await seedConversation(ctx) });
    },
  ],
  [
    "that is a message of the chat",
    async () => {
      await publish();
      return seedMessage(ctx, AGENT, await seedConversation(ctx), {
        ...TALKED,
        ofAssistant: false,
      });
    },
  ],
  ["given an application's own tools", ran({ clientTools: [] })],
  ["of a personal assistant", ran({ ofAssistant: true })],
  [
    "that waits on a question nobody can answer any more",
    async () => {
      await publish();
      return turn({ status: "input_required" });
    },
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
  ],
];

const AGENT_SAYS_NO: Case[] = [
  [
    "switched off in the space",
    async () => {
      await publish();
      await deactivatePackage(scope(), AGENT);
      return turn();
    },
  ],
  [
    "no longer placed in the space",
    async () => {
      await publish({}, (await seedSpace({ orgId: ctx.orgId, name: "Elsewhere" })).id);
      return turn();
    },
  ],
  ["whose version is gone", ran({ versionRef: "0.9.0" })],
  [
    "run at its draft by someone who may not write it",
    async () => {
      await publish();
      await seedSpacePackage(ctx.defaultSpaceId, AGENT, {
        inputSettings: { values: { topic: "news" }, locked: [] },
      });
      const member = await memberHolding(ctx, ["runs:read", "agents:read", "agents:run"]);
      const { id } = await turn({ userId: member.user.id, versionRef: "draft" });
      return { id, headers: authHeaders(member) };
    },
  ],
  ["whose message field is no text", taking({ message: { type: "number" } })],
  ["whose message field is a file", taking({ message: FILE })],
  [
    "whose message field the space locks",
    taking({}, { space: { values: { message: "Hello" }, locked: ["message"] } }),
  ],
  ["that needs another value", taking(NEEDS_TOPIC)],
  ["that needs a file", taking({ report: FILE })],
  [
    "that needs a value its space locks and does not give",
    taking(NEEDS_TOPIC, { space: { values: {}, locked: ["topic"] } }),
  ],
];

describe("a run's can_message", () => {
  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "messaging" });
  });

  /** What the read says, and whether it read the settings of the agent to say it. */
  async function read(arrange: Case[1]) {
    const { id, headers = authHeaders(ctx) } = await arrange();
    const selects = spyOn(db, "select");
    try {
      const response = await app.request(`/api/runs/${id}`, { headers });
      expect(response.status, await response.clone().text()).toBe(200);
      const { can_message } = (await response.json()) as { can_message: unknown };
      const agentRead = selects.mock.calls.some(([fields]) => fields && "organization" in fields);
      return { can_message, agentRead };
    } finally {
      selects.mockRestore();
    }
  }

  describe("is true for a run", () => {
    for (const [name, arrange] of MAY) {
      it(name, async () => {
        expect(await read(arrange)).toEqual({ can_message: true, agentRead: true });
      });
    }
  });

  describe("is false, whatever its agent is, for a run", () => {
    for (const [name, arrange] of RUN_SAYS_NO) {
      it(name, async () => {
        expect(await read(arrange)).toEqual({ can_message: false, agentRead: false });
      });
    }
  });

  describe("is false for a run of an agent", () => {
    for (const [name, arrange] of AGENT_SAYS_NO) {
      it(name, async () => {
        expect(await read(arrange)).toEqual({ can_message: false, agentRead: true });
      });
    }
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

  it("is on the answer of a cancellation", async () => {
    const { id } = await ran({ status: "running" })();
    const cancelled = await app.request(`/api/runs/${id}/cancel`, {
      method: "POST",
      headers: authHeaders(ctx),
    });
    expect(await cancelled.json()).toMatchObject({ status: "cancelled", can_message: true });
  });
});
