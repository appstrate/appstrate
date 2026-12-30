// SPDX-License-Identifier: Apache-2.0

/**
 * `message_space_ids`: the spaces where a person may write an agent a first message, on the agent
 * index (a space's, the organization's) and on the agent's detail, which must say the same.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { orgPackageSettings, packages, packageVersions } from "@appstrate/db/schema";
import { mintSessionId } from "@appstrate/shared-types/chat/session-id";
import { setDefaultModel } from "../../../src/services/org-models.ts";
import { _setSandboxBackendForTesting } from "../../../src/services/orchestrator/sandbox-backends.ts";
import { getTestApp } from "../../helpers/app.ts";
import { assistantOf } from "../../helpers/assistant.ts";
import {
  authHeaders,
  createTestContext,
  memberContext,
  memberHolding,
  orgOnlyHeaders,
  type TestContext,
} from "../../helpers/auth.ts";
import { countTestSelects, db, truncateAll } from "../../helpers/db.ts";
import { registerTestPlatformApp } from "../../helpers/platform-app.ts";
import { flushRedis } from "../../helpers/redis.ts";
import { seedServedAgent } from "../../helpers/responses-api.ts";
import {
  seedConnectionTestIntegration,
  waitForRunPipelineSettled,
} from "../../helpers/run-connection-fixtures.ts";
import { useFakeSandboxBackend } from "../../helpers/fake-sandbox.ts";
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
  seedPackage,
  seedPackageShare,
  seedPublishedVersion,
  seedSpace,
  seedSpaceGrant,
  seedSpacePackage,
} from "../../helpers/seed.ts";

const app = getTestApp();
await registerTestPlatformApp();

type Headers = Record<string, string>;
interface Offer {
  id: string;
  space_ids: string[];
  message_space_ids?: string[];
}

const TEXT = { type: "string" };
const INTERACTION = "dev.appstrate/interaction";
const takes = (message_field: string) => ({ _meta: { [INTERACTION]: { message_field } } });
const READS = ["agents:read", "agents:run", "runs:read"];
const CHATS = ["chat:read", "chat:write", "mcp:read"];

describe("message_space_ids", () => {
  let ctx: TestContext;
  let agent: string;
  let restore = () => {};
  scriptedRuns(() => {
    restore();
    restore = () => {};
  });

  beforeEach(async () => {
    await truncateAll();
    await flushRedis();
    ctx = await createTestContext({ orgSlug: "talks" });
    agent = await seedServedAgent(ctx, "agent");
  });

  const read = async <T>(path: string, headers: Headers): Promise<T> => {
    const res = await app.request(path, { headers });
    expect(res.status, await res.clone().text()).toBe(200);
    return (await res.json()) as T;
  };
  /** The agent as the organization's index and its detail state it. */
  const everywhere = async (id = agent, who = ctx) => {
    const { data } = await read<{ data: Offer[] }>(
      `/api/orgs/${ctx.orgId}/agents`,
      orgOnlyHeaders(who),
    );
    const detail = await read<Offer>(`/api/packages/agents/${id}`, authHeaders(who));
    return [data.find((row) => row.id === id), detail];
  };
  /** Where the agent is offered, on which both doors agree, as the space's own index does. */
  const offered = async (id = agent, who = ctx) => {
    const [row, detail] = await everywhere(id, who);
    expect(detail!.message_space_ids).toEqual(row!.message_space_ids!);
    const { data } = await read<{ data: Offer[] }>("/api/agents", authHeaders(who));
    const here = row!.message_space_ids!.filter((space) => space === ctx.defaultSpaceId);
    expect(data.find((one) => one.id === id)!.message_space_ids).toEqual(here);
    return row!.message_space_ids!;
  };
  const settings = (
    values: Record<string, unknown>,
    locked: string[],
    spaceId = ctx.defaultSpaceId,
  ) => seedSpacePackage(spaceId, agent, { inputSettings: { values, locked } });
  const change = (row: Partial<typeof packages.$inferInsert>, id = agent) =>
    db.update(packages).set(row).where(eq(packages.id, id));
  const redraft = async (manifest: Record<string, unknown>, id = agent) => {
    const [row] = await db.select().from(packages).where(eq(packages.id, id));
    const draftManifest = { ...(row!.draftManifest as Record<string, unknown>), ...manifest };
    await change({ draftManifest }, id);
  };
  const MESSAGE = {
    input: { schema: { type: "object", properties: { message: TEXT } } },
    ...takes("message"),
  };
  const send = (id = agent) =>
    Promise.resolve(
      app.request(`/api/agents/${id}/run?version=draft`, {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({
          input: { message: "Hello" },
          agent_conversation_id: mintSessionId(),
        }),
      }),
    );
  const seedSkill = (id: string, homeSpaceId: string) =>
    seedPackage({
      id,
      orgId: ctx.orgId,
      homeSpaceId,
      type: "skill",
      draftManifest: { name: id, version: "1.0.0", type: "skill" },
      draftContent: "---\nname: skill\ndescription: One.\n---\n",
    });
  const refusal = async (res: Response) =>
    `${res.status} ${((await res.json()) as { code: string }).code}`;

  describe("offers an agent", () => {
    it("whose message field is open, with no model to run it", async () => {
      expect(await offered()).toEqual([ctx.defaultSpaceId]);
    });

    it("that still asks for what its person can give", async () => {
      const file = { type: "string", format: "uri", contentMediaType: "application/pdf" };
      const properties = { message: TEXT, topic: TEXT, file };
      await redraft({
        input: { schema: { type: "object", properties, required: ["message", "topic", "file"] } },
      });
      expect(await offered()).toEqual([ctx.defaultSpaceId]);
      await settings({}, ["file"]);
      expect(await offered()).toEqual([ctx.defaultSpaceId]);
    });

    it("whose required integration awaits an account", async () => {
      const sandbox = useFakeSandboxBackend();
      try {
        await seedConnectionTestIntegration(ctx, "@talks/mail");
        await redraft({
          dependencies: { integrations: { "@talks/mail": "^1.0.0" } },
          integrations_configuration: { "@talks/mail": { tools: ["search"], required: true } },
        });
        expect(await offered()).toEqual([ctx.defaultSpaceId]);
      } finally {
        sandbox.close();
      }
    });

    const tone = { $ref: "#/$defs/tone" };
    const $defs = { tone: { type: "string", enum: ["warm"] } };
    /** Each holds once the message is there; the last one declares the field the space locks. */
    const rules: [string, Record<string, unknown>][] = [
      ["`anyOf`", { anyOf: [{ required: ["message"] }] }],
      ["`minProperties`", { minProperties: 2 }],
      ["`dependentRequired`", { dependentRequired: { tone: ["message"] } }],
      [
        "`patternProperties`",
        { properties: { message: TEXT }, patternProperties: { "^tone$": tone } },
      ],
    ];
    it.each(rules)("whose first message satisfies its %s", async (_, rule) => {
      await setDefaultModel(ctx.orgId, await seedScriptedModel(ctx.orgId));
      scriptModel(async () => "Done.");
      const properties = { message: TEXT, tone };
      const schema = { type: "object", properties, additionalProperties: false, $defs, ...rule };
      await redraft({ input: { schema } });
      await settings({ tone: "warm" }, ["tone"]);
      expect(await offered()).toEqual([ctx.defaultSpaceId]);
      await runEnded((await created(await send())).id);
      await waitForRunPipelineSettled();
    });

    it.each(["runner", "operator", "builder", "admin"] as const)(
      "to a preset `%s`",
      async (preset) => {
        const who = await memberContext(ctx, "member", preset);
        expect(await offered(agent, who)).toEqual([ctx.defaultSpaceId]);
      },
    );
  });

  describe("does not offer", () => {
    /** Each with what the launch answers to a first message there. */
    const refusals: [string, string, () => Promise<unknown>][] = [
      ["one with no message field", "400 agent_takes_no_message", () => redraft({ _meta: {} })],
      [
        "one whose message field is no text",
        "400 agent_takes_no_message",
        () => redraft(takes("elsewhere")),
      ],
      [
        "one whose message field is locked",
        "400 agent_takes_no_message",
        () => settings({ message: "Hi" }, ["message"]),
      ],
      ["one with no instructions", "400 empty_prompt", () => change({ draftContent: " \n\t" })],
      [
        "one whose required field is locked empty",
        "400 agent_takes_no_message",
        async () => {
          const properties = { message: TEXT, topic: TEXT };
          await redraft({ input: { schema: { type: "object", properties, required: ["topic"] } } });
          await settings({}, ["topic"]);
        },
      ],
      [
        "one whose locked value its definition no longer takes",
        "400 validation_failed",
        async () => {
          const properties = { message: TEXT, tone: { type: "string", enum: ["warm"] } };
          await redraft({ input: { schema: { type: "object", properties } } });
          await settings({ tone: "cold" }, ["tone"]);
        },
      ],
      [
        "one whose locked value a definition it refers to no longer takes",
        "400 validation_failed",
        async () => {
          const properties = { message: TEXT, tone: { $ref: "#/$defs/tone" } };
          const $defs = { tone: { type: "string", enum: ["warm"] } };
          await redraft({ input: { schema: { type: "object", properties, $defs } } });
          await settings({ tone: "cold" }, ["tone"]);
        },
      ],
      [
        "one that takes no other field, when a stored value is of none it declares",
        "400 validation_failed",
        async () => {
          const properties = { message: TEXT };
          await redraft({
            input: { schema: { type: "object", properties, additionalProperties: false } },
          });
          await settings({ gone: "x" }, []);
        },
      ],
      [
        "one whose skill does not exist",
        "400 missing_skill",
        () => redraft({ dependencies: { skills: { "@talks/none": "^1.0.0" } } }),
      ],
      [
        "one whose integration does not exist, required or not",
        "409 missing_integration_connection",
        () => redraft({ dependencies: { integrations: { "@talks/none": "^1.0.0" } } }),
      ],
      [
        "one whose integration is published at no version it pins, required or not",
        "422 dependency_unresolved",
        async () => {
          await seedConnectionTestIntegration(ctx, "@talks/mail");
          await redraft({ dependencies: { integrations: { "@talks/mail": "^2.0.0" } } });
        },
      ],
      [
        "one whose integration does not load at the version it pins",
        "409 missing_integration_connection",
        async () => {
          await seedConnectionTestIntegration(ctx, "@talks/mail");
          await db
            .update(packageVersions)
            .set({ manifest: { name: "@talks/mail", type: "integration", version: "1.0.0" } })
            .where(eq(packageVersions.packageId, "@talks/mail"));
          await redraft({ dependencies: { integrations: { "@talks/mail": "^1.0.0" } } });
        },
      ],
    ];
    it.each(refusals)("%s", async (_, answer, spoil) => {
      await setDefaultModel(ctx.orgId, await seedScriptedModel(ctx.orgId));
      expect(await offered()).toEqual([ctx.defaultSpaceId]);
      await spoil();
      expect(await offered()).toEqual([]);
      expect(await refusal(await send())).toBe(answer);
    });

    it("one switched off in the space", async () => {
      await seedSpacePackage(ctx.defaultSpaceId, agent, { enabled: false });
      const [row, detail] = await everywhere();
      expect(row).toBeUndefined();
      expect(detail!.message_space_ids).toEqual([]);
    });

    it("a personal assistant", async () => {
      const { packageId } = await assistantOf(ctx);
      // Nothing else keeps it out.
      await redraft({ ...MESSAGE, dependencies: {} }, packageId);
      const [row, detail] = await everywhere(packageId);
      expect(row?.message_space_ids ?? []).toEqual([]);
      expect(detail!.space_ids).not.toEqual([]);
      expect(detail!.message_space_ids).toEqual([]);
    });
  });

  describe("judges the skills", () => {
    const id = "@talks/skill";
    const needs = (range = "^1.0.0") => ({ dependencies: { skills: { [id]: range } } });

    it("by the version pinned", async () => {
      await redraft(needs());
      await seedSkill(id, ctx.defaultSpaceId);
      expect(await offered()).toEqual([]);
      await seedPublishedVersion(id, "1.0.0");
      expect(await offered()).toEqual([ctx.defaultSpaceId]);
      await redraft(needs("^2.0.0"));
      expect(await offered()).toEqual([]);
    });

    it("from the agent's home, wherever it is launched", async () => {
      const elsewhere = await seedSpace({ orgId: ctx.orgId, name: "Elsewhere" });
      await seedSkill(id, elsewhere.id);
      await seedPublishedVersion(id, "1.0.0");
      await redraft(needs());
      await seedSpacePackage(elsewhere.id, agent);
      expect(await offered()).toEqual([]);
      await seedPackageShare(ctx.defaultSpaceId, id);
      expect(await offered()).toEqual([ctx.defaultSpaceId, elsewhere.id]);
    });
  });

  describe("judges the integrations", () => {
    const LOCAL = "@talks/mail";
    const uses = (required: boolean) => ({
      dependencies: { integrations: { [LOCAL]: "^1.0.0" } },
      integrations_configuration: { [LOCAL]: { tools: ["search"], required } },
    });

    it("space by space, a required one being active there", async () => {
      const sandbox = useFakeSandboxBackend();
      try {
        const other = await seedSpace({ orgId: ctx.orgId, name: "Other" });
        await seedConnectionTestIntegration(ctx, LOCAL);
        await seedSpacePackage(other.id, agent);
        await redraft(uses(true));
        expect(await offered()).toEqual([ctx.defaultSpaceId]);
        await seedSpacePackage(other.id, LOCAL);
        expect(await offered()).toEqual([ctx.defaultSpaceId, other.id]);
        await seedSpacePackage(other.id, LOCAL, { enabled: false });
        await redraft(uses(false));
        expect(await offered()).toEqual([ctx.defaultSpaceId, other.id]);
      } finally {
        sandbox.close();
      }
    });

    it("by the sandbox a run would need, on an instance with none", async () => {
      restore = await installRuntimeBoundSystemPackages();
      _setSandboxBackendForTesting(null);
      try {
        await seedConnectionTestIntegration(ctx, LOCAL);
        // Left unbound, an optional one starts nothing.
        await redraft(uses(false));
        expect(await offered()).toEqual([ctx.defaultSpaceId]);
        await redraft(uses(true));
        expect(await offered()).toEqual([]);
        await redraft({
          dependencies: { integrations: { "@appstrate/sandbox": "^1.0.0" } },
          integrations_configuration: {},
        });
        expect(await offered()).toEqual([]);
      } finally {
        _setSandboxBackendForTesting(undefined);
      }
    });
  });

  describe("answers for the person who asks", () => {
    it("on the draft for its author, on the published version for a reader", async () => {
      const reader = await memberHolding(ctx, [...READS, ...CHATS]);
      expect(await offered(agent, reader)).toEqual([ctx.defaultSpaceId]);
      await redraft({ _meta: {} });
      expect(await offered()).toEqual([]);
      expect(await offered(agent, reader)).toEqual([ctx.defaultSpaceId]);

      const silent = await seedServedAgent(ctx, "silent", { _meta: {} });
      await redraft(MESSAGE, silent);
      expect(await offered(silent)).toEqual([ctx.defaultSpaceId]);
      expect(await offered(silent, reader)).toEqual([]);
    });

    it("never offering a reader an unpublished agent", async () => {
      const id = "@talks/draft";
      const draftManifest = { name: id, type: "agent", version: "1.0.0", ...MESSAGE };
      await seedAgent({ id, orgId: ctx.orgId, homeSpaceId: ctx.defaultSpaceId, draftManifest });
      await seedSpacePackage(ctx.defaultSpaceId, id);
      expect(await offered(id)).toEqual([ctx.defaultSpaceId]);
      expect(await offered(id, await memberHolding(ctx, [...READS, ...CHATS]))).toEqual([]);
    });

    it("leaving out the space where they may not use the chat, launch, or read their runs", async () => {
      const [mute, idle, blind] = [
        await seedSpace({ orgId: ctx.orgId, name: "Mute" }),
        await seedSpace({ orgId: ctx.orgId, name: "Idle" }),
        await seedSpace({ orgId: ctx.orgId, name: "Blind" }),
      ];
      for (const space of [mute, idle, blind]) await seedSpacePackage(space.id, agent);
      const reader = await memberHolding(ctx, [...READS, ...CHATS]);
      const holding = (spaceId: string, permissions: string[]) =>
        seedSpaceGrant({ orgId: ctx.orgId, spaceId, userId: reader.user.id, permissions });
      await holding(mute.id, READS);
      await holding(idle.id, ["agents:read", "runs:read", ...CHATS]);
      await holding(blind.id, ["agents:read", "agents:run", ...CHATS]);
      const [row] = await everywhere(agent, reader);
      expect(row!.space_ids.toSorted()).toEqual(
        [ctx.defaultSpaceId, mute.id, idle.id, blind.id].toSorted(),
      );
      expect(await offered(agent, reader)).toEqual([ctx.defaultSpaceId]);
    });

    it("leaving out the space that locks its message field, in the order of `space_ids`", async () => {
      const others: string[] = [];
      for (const name of ["Second", "Third"]) {
        const space = await seedSpace({ orgId: ctx.orgId, name });
        await seedSpacePackage(space.id, agent);
        others.push(space.id);
      }
      const [row] = await everywhere();
      expect(await offered()).toEqual(row!.space_ids);
      expect(row!.space_ids).toHaveLength(3);
      await settings({ message: "Hi" }, ["message"], others[0]);
      expect(await offered()).toEqual(row!.space_ids.filter((id) => id !== others[0]));
    });

    it("a dashboard session only", async () => {
      const { rawKey } = await seedApiKey({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        createdBy: ctx.user.id,
        scopes: ["agents:run", "agents:read", "agents:write"],
      });
      const headers = { Authorization: `Bearer ${rawKey}` };
      const { data } = await read<{ data: Offer[] }>("/api/agents", headers);
      const detail = await read<Offer>(`/api/packages/agents/${agent}`, headers);
      for (const offer of [data.find((row) => row.id === agent)!, detail]) {
        expect(offer.space_ids).toEqual([ctx.defaultSpaceId]);
        expect(offer).not.toHaveProperty("message_space_ids");
      }
    });
  });

  it("judges as the launch does", async () => {
    await setDefaultModel(ctx.orgId, await seedScriptedModel(ctx.orgId));
    scriptModel(async () => "Done.");
    expect(await offered()).toEqual([ctx.defaultSpaceId]);
    await runEnded((await created(await send())).id);
    await waitForRunPipelineSettled();

    await db.insert(orgPackageSettings).values({
      orgId: ctx.orgId,
      packageId: agent,
      inputValues: { gone: "x" },
    });
    await runEnded((await created(await send())).id);
    await waitForRunPipelineSettled();
    expect(await offered()).toEqual([ctx.defaultSpaceId]);

    await settings({ message: "Hi" }, ["message"]);
    expect(await offered()).toEqual([]);
    expect(await refusal(await send())).toStartWith("400 ");
  });

  /** The queries of a read, once what it caches is warm. */
  const cost = async (action: () => Promise<unknown>, pattern = /^\s*(select|with)/i) => {
    await action();
    return countTestSelects(action, pattern);
  };

  it.skipIf(process.env.TEST_TIER !== "0")(
    "costs the index one query when no agent takes a message, none for who may not write one",
    async () => {
      await redraft({ _meta: {} });
      await seedServedAgent(ctx, "silent", { _meta: {} });
      const costFor = async (permissions: string[]) => {
        const reader = await memberHolding(ctx, permissions);
        const index = () => read(`/api/orgs/${ctx.orgId}/agents`, orgOnlyHeaders(reader));
        // The settings are read only of an agent that takes a message.
        expect(await cost(index, /"org_package_settings"/)).toBe(0);
        return cost(index);
      };
      const mute = await costFor([...READS, "chat:read", "mcp:read", "agents:write"]);
      expect(await costFor([...READS, ...CHATS, "agents:write"])).toBe(mute + 1);
      await redraft(MESSAGE);
      expect(await costFor([...READS, "chat:read", "mcp:read", "agents:write"])).toBe(mute);
    },
  );

  it.skipIf(process.env.TEST_TIER !== "0")(
    "costs the index as many queries for 20 agents as for one, in 4 spaces as in one",
    async () => {
      const seedFull = async (n: number) => {
        const skill = `@talks/skill-${n}`;
        await seedSkill(skill, ctx.defaultSpaceId);
        await seedPublishedVersion(skill, "1.0.0");
        await seedConnectionTestIntegration(ctx, `@talks/mail-${n}`);
        return seedServedAgent(ctx, `full-${n}`, {
          dependencies: {
            skills: { [skill]: "^1.0.0" },
            integrations: { [`@talks/mail-${n}`]: "^1.0.0" },
          },
        });
      };
      const { rawKey } = await seedApiKey({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        createdBy: ctx.user.id,
        scopes: ["agents:read", "agents:run"],
      });
      const index = () => read(`/api/orgs/${ctx.orgId}/agents`, orgOnlyHeaders(ctx));
      const without = () => read("/api/agents", { Authorization: `Bearer ${rawKey}` });
      await seedFull(0);
      const one = { with: await cost(index), without: await cost(without) };
      for (let n = 1; n < 20; n++) await seedFull(n);
      const twenty = { with: await cost(index), without: await cost(without) };
      expect(twenty).toEqual(one);
      for (const name of ["B", "C", "D"]) {
        const space = await seedSpace({ orgId: ctx.orgId, name });
        for (let n = 0; n < 20; n++) await seedSpacePackage(space.id, `@talks/full-${n}`);
      }
      expect(await cost(index)).toBe(one.with);
    },
  );
});
