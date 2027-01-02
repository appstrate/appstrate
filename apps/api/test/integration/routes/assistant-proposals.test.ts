// SPDX-License-Identifier: Apache-2.0

/**
 * What an assistant proposes of its own settings, and the person's click
 * (`/api/orgs/{orgId}/assistant/proposals/{id}`): the card is worked out from what is stored, it is
 * applied whole by the ordinary services or not at all, and once. How the model reaches
 * `createProposal`: `run-tools-mcp.test.ts`.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { eq, ne } from "drizzle-orm";
import { parseManifestIntegrations, parseManifestSkills } from "@appstrate/core/dependencies";
import {
  assistantProposals,
  auditEvents,
  chatSessions,
  integrationConnections,
  integrationPins,
  organizationMembers,
  organizations,
  packages,
  schedules,
  spacePackages,
  spaces,
} from "@appstrate/db/schema";
import { toolDefinitionFingerprint, type Tool } from "@appstrate/mcp-transport";
import { isMemoryEnabled } from "../../../src/services/agent-memory.ts";
import {
  proposeSettingsSchema,
  type ChangeRequest,
} from "../../../src/services/assistant/change-requests.ts";
import type { Assistant } from "../../../src/services/assistant/assistant.ts";
import {
  createProposal,
  describeProposalAnswers,
  type ProposalWire,
} from "../../../src/services/assistant/proposals.ts";
import { convertPersonalSpaceToTeam } from "../../../src/services/spaces.ts";
import { getTestApp } from "../../helpers/app.ts";
import { assistantOf, writeSkill } from "../../helpers/assistant.ts";
import {
  createTestContext,
  memberContext,
  orgOnlyHeaders,
  type TestContext,
} from "../../helpers/auth.ts";
import {
  bearerApiKeyAuth,
  seedProxyConnection,
  seedProxyIntegration,
} from "../../helpers/credential-proxy-fixtures.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { seedConversation, seedMessage } from "../../helpers/message-fixtures.ts";
import {
  apiIntegrationManifest,
  remoteIntegrationManifest,
} from "../../helpers/integration-manifests.ts";
import { heldTransactions, quiet, waitsOn } from "../../helpers/pg-locks.ts";
import { registerTestPlatformApp } from "../../helpers/platform-app.ts";
import { seedDefaultOrgModel } from "../../helpers/run-connection-fixtures.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import { seedSchedule, seedSpacePackage } from "../../helpers/seed.ts";
import { describeRequiresPostgres } from "../../helpers/tier.ts";
import { insertToolApprovals, snapshotTools, tool } from "../../helpers/tool-policy.ts";

const app = getTestApp();
await registerTestPlatformApp();

const CRM = "@acme/crm";
const HELPDESK = "@acme/helpdesk";
const SKILL = "@acme/tone";
const SESSION = "chs_proposals";

let ctx: TestContext;
let assistant: Assistant;
let runId: string;
let connectionId: string;
let uninstall: () => void;

beforeEach(async () => {
  await truncateAll();
  uninstall = await installRuntimeBoundSystemPackages();
  ctx = await createTestContext({ orgSlug: "acme" });
  assistant = await assistantOf(ctx);
  const { spaceId } = assistant.scope;
  await db.insert(chatSessions).values({ id: SESSION, orgId: ctx.orgId, userId: ctx.user.id });
  runId = (await seedMessage(ctx, assistant.packageId, SESSION, { spaceId })).id;
  await seedProxyIntegration(
    ctx,
    apiIntegrationManifest({
      name: CRM,
      displayName: "CRM",
      auths: { primary: bearerApiKeyAuth(["https://crm.example.com/**"]) },
      apiCall: { authKey: "primary" },
    }),
  );
  await seedSpacePackage(spaceId, CRM);
  connectionId = await seedProxyConnection(
    { ...ctx, defaultSpaceId: spaceId },
    CRM,
    "primary",
    { token: "t" },
    "sales@acme.test",
  );
  await writeSkill(ctx, "tone", "Write plainly.", spaceId);
  await seedDefaultOrgModel(ctx);
});

afterEach(() => uninstall());

const propose = (
  changes: ChangeRequest[],
  of = assistant,
  message = { runId, chatSessionId: SESSION },
): Promise<ProposalWire> =>
  createProposal(
    of,
    message,
    // As the tool reads the model's call.
    proposeSettingsSchema.parse({ changes, reason: "They asked for it" }),
  );

/** No card is made of `changes`, for a reason that `words` tell. */
async function expectRefused(changes: ChangeRequest[], words: RegExp, of = assistant) {
  await expect(propose(changes, of)).rejects.toThrow(words);
  expect(await db.select().from(assistantProposals)).toHaveLength(0);
}

function decide(id: string, answer: "accept" | "refuse" | "", who = ctx) {
  return app.request(`/api/orgs/${who.orgId}/assistant/proposals/${id}${answer && `/${answer}`}`, {
    method: answer ? "POST" : "GET",
    headers: orgOnlyHeaders(who),
  });
}

async function decided(id: string, answer: "accept" | "refuse"): Promise<ProposalWire> {
  const res = await decide(id, answer);
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as ProposalWire;
}

/** What the organization lets its members do in their own space. */
const personalRole = (personalSpacePresetRole: "admin" | "operator") =>
  db.update(organizations).set({ personalSpacePresetRole }).where(eq(organizations.id, ctx.orgId));

const saved = async () =>
  (await db.select().from(packages).where(eq(packages.id, assistant.packageId)))[0]!;
const settings = async () =>
  (
    await db.select().from(spacePackages).where(eq(spacePackages.packageId, assistant.packageId))
  )[0]!;

const DAILY = {
  kind: "schedule" as const,
  action: "create" as const,
  name: "Morning",
  request: "Sum up the new leads",
  cron_expression: "0 8 * * *",
  timezone: "America/Toronto",
};
const crmChange = (more: Partial<Extract<ChangeRequest, { kind: "integration" }>> = {}) => ({
  kind: "integration" as const,
  action: "set" as const,
  id: CRM,
  tools: ["api_call"],
  ...more,
});

describe("the card", () => {
  it("shows the old and new values from what is stored", async () => {
    const before = (await saved()).draftContent;
    const card = await propose([
      { kind: "instructions", text: "Be brief." },
      { kind: "memory", enabled: false },
      { kind: "skill", action: "add", id: SKILL },
    ]);
    expect(card).toMatchObject({ status: "open", runId, chat_session_id: SESSION });
    expect(card.changes).toEqual([
      { kind: "instructions", before: before!, after: "Be brief." },
      { kind: "memory", before: true, after: false },
      { kind: "skill", action: "add", id: SKILL, display_name: "tone" },
    ]);
    // Nothing is written before the click.
    expect((await saved()).draftContent).toBe(before);
    const served = await decide(card.id, "");
    expect(served.status, await served.clone().text()).toBe(200);
    expect(await served.json()).toEqual(card as unknown as Record<string, unknown>);
  });

  it("names the account, the tools and whether each can write; reads only unless asked", async () => {
    const [read] = (await propose([crmChange({ connection_id: connectionId })])).changes;
    expect(read).toMatchObject({
      kind: "integration",
      before: null,
      after: {
        display_name: "CRM",
        tools: [{ name: "api_call", writes: false }],
        api_access: { methods: ["GET", "HEAD"] },
        accounts: [{ id: connectionId, label: "sales@acme.test" }],
      },
    });
    const [write] = (await propose([crmChange({ access: "write" })])).changes;
    expect(write).toMatchObject({
      after: { tools: [{ name: "api_call", writes: true }], api_access: null },
    });
  });

  it("says what accepting it takes: the accounts only when it names one", async () => {
    const needs = async (...changes: ChangeRequest[]) =>
      (await propose(changes)).required_permissions;
    expect(await needs(crmChange())).toEqual(["agents:run"]);
    expect(await needs(crmChange({ connection_id: connectionId }), DAILY)).toEqual([
      "agents:run",
      "integrations:connect",
      "schedules:write",
    ]);
    expect(await needs({ kind: "memory", enabled: false })).toEqual([]);
  });

  it("says what a scheduled run gets: its model and its integrations as they will be", async () => {
    const card = await propose([crmChange({ connection_id: connectionId }), DAILY]);
    expect(card.changes[1]).toMatchObject({
      kind: "schedule",
      before: null,
      after: { name: "Morning", request: "Sum up the new leads", enabled: true },
      run: {
        model: { label: "Connection Fixture GPT" },
        integrations: [{ id: CRM, tools: [{ name: "api_call", writes: false }] }],
      },
    });
  });

  const REFUSED: Record<string, [ChangeRequest[], RegExp]> = {
    "the platform's own tools": [
      [{ kind: "integration", action: "remove", id: "@appstrate/platform" }],
      /My assistant/,
    ],
    "two changes of one thing": [
      [
        { kind: "skill", action: "add", id: SKILL },
        { kind: "skill", action: "remove", id: SKILL },
      ],
      /make it one/,
    ],
    "a skill the person does not have": [
      [{ kind: "skill", action: "add", id: "@acme/secret" }],
      /No skill/,
    ],
    "an integration the person does not have": [
      [{ ...crmChange(), id: "@acme/secret" }],
      /No integration/,
    ],
    "a tool that does not exist": [[crmChange({ tools: ["drop_tables"] })], /Not usable/],
    "an account that is not theirs": [
      [crmChange({ connection_id: "00000000-0000-4000-8000-000000000000" })],
      /not an account/,
    ],
    "a model they cannot choose": [
      [{ kind: "model", model_id: "00000000-0000-4000-8000-000000000000" }],
      /not one this person can choose/,
    ],
    "a schedule that would never run": [[{ ...DAILY, timezone: "Mars/Olympus" }], /timezone/i],
    "a schedule of another agent": [
      [{ kind: "schedule", action: "remove", id: "sched_none" }],
      /No schedule/,
    ],
  };
  for (const [what, [changes, words]] of Object.entries(REFUSED)) {
    it(`is not made for ${what}, and says why`, () => expectRefused(changes, words));
  }

  it("is not made of a writing tool under a read-only change", async () => {
    await seedHelpdesk();
    const asked = { kind: "integration", action: "set", id: HELPDESK } as const;
    await expectRefused(
      [{ ...asked, tools: ["list_tickets", "send_reply"] }],
      /can change something: send_reply/,
    );
    const card = await propose([
      { ...asked, tools: ["list_tickets", "send_reply"], access: "write" },
    ]);
    expect(card.changes[0]).toMatchObject({
      after: {
        tools: [
          { name: "list_tickets", writes: false },
          { name: "send_reply", writes: true },
        ],
      },
    });
  });

  it("asks for writing only for what the list did not let change yet", async () => {
    await seedHelpdesk();
    const asked = { kind: "integration", action: "set", id: HELPDESK } as const;
    const accept = async (change: ChangeRequest) =>
      decided((await propose([change])).id, "accept").then(({ status }) => status);
    expect(await accept({ ...asked, tools: ["list_tickets"] })).toBe("applied");
    const both = { ...asked, tools: ["list_tickets", "send_reply"] };
    await expect(propose([both])).rejects.toThrow(/can change something: send_reply/);
    expect(await accept({ ...both, access: "write" })).toBe("applied");
    // On the list with it, it stays there with it, unless reading alone is asked.
    expect(await accept(both)).toBe("applied");
    await expect(propose([{ ...both, access: "read" }])).rejects.toThrow(
      /can change something: send_reply/,
    );
  });

  it("is not made for a right the person does not hold", async () => {
    const operator = await memberContext(ctx, "member");
    await personalRole("operator");
    const theirs = await assistantOf(operator);
    await expectRefused([DAILY], /role does not let them.*schedules:write/, theirs);
  });
});

describe("the click", () => {
  it("applies every line through the ordinary services, and records them", async () => {
    const card = await propose([
      { kind: "instructions", text: "Be brief." },
      { kind: "memory", enabled: false },
      { kind: "skill", action: "add", id: SKILL },
      crmChange({ connection_id: connectionId }),
      DAILY,
    ]);
    const done = await decided(card.id, "accept");
    const [schedule] = await db.select().from(schedules);
    expect(done.status).toBe("applied");

    const agent = await saved();
    const manifest = agent.draftManifest as Record<string, unknown>;
    expect(agent.draftContent).toBe("Be brief.");
    expect(parseManifestSkills(manifest).map(({ id }) => id)).toEqual([SKILL]);
    expect(parseManifestIntegrations(manifest).find(({ id }) => id === CRM)).toMatchObject({
      tools: ["api_call"],
      api_access: { methods: ["GET", "HEAD"] },
    });
    // The rest of its list is untouched.
    expect(
      parseManifestIntegrations(manifest).find(({ id }) => id === "@appstrate/platform")!.tools,
    ).toContain("invoke_operation");
    expect((await settings()).memoryEnabled).toBe(false);
    expect(await db.select().from(integrationPins)).toMatchObject([
      { packageId: assistant.packageId, integrationId: CRM, userId: ctx.user.id },
    ]);
    expect(schedule).toMatchObject({
      packageId: assistant.packageId,
      userId: ctx.user.id,
      enabled: true,
      message: { text: "Sum up the new leads" },
      connectionOverrides: { [CRM]: [connectionId] },
    });
    expect(schedule!.nextRunAt).not.toBeNull();

    const events = await db.select().from(auditEvents);
    expect(events.find(({ action }) => action === "schedule.created")).toMatchObject({
      resourceId: schedule!.id,
      after: {
        timezone: "America/Toronto",
        message: { text: "Sum up the new leads" },
        connectionOverrides: { [CRM]: [connectionId] },
        actorId: ctx.user.id,
      },
    });
    const actions = events.map(({ action }) => action);
    for (const action of [
      "package.updated",
      "integration.member_pin.upserted",
      "assistant.proposal_accepted",
    ]) {
      expect(actions).toContain(action);
    }
  });

  it("applies once, however many clicks arrive together", async () => {
    const card = await propose([DAILY]);
    const answers = await Promise.all(Array.from({ length: 5 }, () => decided(card.id, "accept")));
    expect(await db.select().from(schedules)).toHaveLength(1);
    for (const answer of answers) expect(answer).toEqual(answers[0]!);
    expect(await decided(card.id, "accept")).toEqual(answers[0]!);
    // The first answer is the only one.
    expect((await decided(card.id, "refuse")).status).toBe("applied");
  });

  /**
   * Accepts `id`, `change` made between the last check of the acceptance and its writes. Only a
   * transaction of this request is held: the message an answered card opens has its own, at any
   * moment.
   */
  async function acceptWhile(id: string, change: () => Promise<unknown>) {
    const transaction = db.transaction.bind(db);
    const accepting = new AsyncLocalStorage<true>();
    let changed = false;
    const held = spyOn(db, "transaction").mockImplementation((async (
      ...args: Parameters<typeof transaction>
    ) => {
      if (accepting.getStore() && !changed) {
        changed = true;
        await change();
      }
      return transaction(...args);
    }) as typeof db.transaction);
    try {
      return await accepting.run(true, () => decide(id, "accept"));
    } finally {
      held.mockRestore();
    }
  }
  const settled = async (answer: Response) => ((await answer.json()) as ProposalWire).status;

  it("applies nothing more when another click applied it since it was read", async () => {
    const card = await propose([DAILY]);
    const answer = await acceptWhile(card.id, () => decided(card.id, "accept"));
    expect(await settled(answer)).toBe("applied");
    expect(await db.select().from(schedules)).toHaveLength(1);
  });

  it("applies nothing when the conversation goes back as it is applied", async () => {
    const card = await propose([DAILY]);
    const answer = await acceptWhile(card.id, () =>
      db.update(chatSessions).set({ headRunId: null }).where(eq(chatSessions.id, SESSION)),
    );
    expect(await answer.json()).toMatchObject({ status: 409, code: "chat_head_moved" });
    expect(await db.select().from(schedules)).toEqual([]);
    expect((await (await decide(card.id, "")).json()) as ProposalWire).toMatchObject({
      status: "open",
    });
  });

  it("is out of date when an account changes as it is applied, unless the card names its own", async () => {
    const { spaceId } = assistant.scope;
    const named = await propose([crmChange({ connection_id: connectionId })]);
    const card = await propose([crmChange()]);
    const pin = { packageId: assistant.packageId, integrationId: CRM, userId: ctx.user.id };
    const pinOther = async () => {
      const other = await seedProxyConnection(
        { ...ctx, defaultSpaceId: spaceId },
        CRM,
        "primary",
        { token: "t2" },
        "support@acme.test",
      );
      await db.insert(integrationPins).values({ ...pin, spaceId, connectionIds: [other] });
    };
    expect(await settled(await acceptWhile(card.id, pinOther))).toBe("out_of_date");
    await db.delete(integrationPins);
    await db.delete(integrationConnections).where(ne(integrationConnections.id, connectionId));
    expect(await settled(await acceptWhile(named.id, pinOther))).toBe("applied");
    expect(await db.select().from(integrationPins)).toMatchObject([
      { ...pin, connectionIds: [connectionId] },
    ]);
  });

  it("is applied after another card accepted at the same moment, which touched nothing of it", async () => {
    const card = await propose([crmChange()]);
    const other = await propose([{ kind: "instructions", text: "Answer in French." }]);
    const answer = await acceptWhile(card.id, async () => {
      expect((await decided(other.id, "accept")).status).toBe("applied");
    });
    expect(await settled(answer)).toBe("applied");
    const { draftContent, draftManifest } = await saved();
    expect(draftContent).toBe("Answer in French.");
    expect(parseManifestIntegrations(draftManifest as Record<string, unknown>)).toContainEqual(
      expect.objectContaining({ id: CRM, tools: ["api_call"] }),
    );
  });

  it("is out of date after another card accepted at the same moment, which changed what it says", async () => {
    const card = await propose([{ kind: "instructions", text: "Answer in English." }]);
    const other = await propose([{ kind: "instructions", text: "Answer in French." }]);
    const answer = await acceptWhile(card.id, async () => {
      expect((await decided(other.id, "accept")).status).toBe("applied");
    });
    expect(await settled(answer)).toBe("out_of_date");
    expect((await saved()).draftContent).toBe("Answer in French.");
  });

  it("changes a schedule, then removes it", async () => {
    const existing = await seedSchedule({
      packageId: assistant.packageId,
      orgId: ctx.orgId,
      spaceId: assistant.scope.spaceId,
      userId: ctx.user.id,
      name: "Morning",
      cronExpression: "0 8 * * *",
      message: { text: "Old" },
    });
    const change = await propose([
      { kind: "schedule", action: "change", id: existing.id, request: "New", enabled: false },
    ]);
    expect(change.changes[0]).toMatchObject({
      before: { request: "Old", enabled: true },
      after: { request: "New", enabled: false },
      run: null,
    });
    expect((await decided(change.id, "accept")).status).toBe("applied");
    expect((await db.select().from(schedules))[0]).toMatchObject({
      enabled: false,
      name: "Morning",
      cronExpression: "0 8 * * *",
      message: { text: "New" },
    });
    const removal = await propose([{ kind: "schedule", action: "remove", id: existing.id }]);
    expect((await decided(removal.id, "accept")).status).toBe("applied");
    expect(await db.select().from(schedules)).toHaveLength(0);
  });

  it("applies nothing of a card one line of which is out of date", async () => {
    const card = await propose([
      { kind: "instructions", text: "Be brief." },
      { kind: "memory", enabled: false },
      DAILY,
    ]);
    await db
      .update(packages)
      .set({ draftContent: "I changed it myself." })
      .where(eq(packages.id, assistant.packageId));
    expect((await decided(card.id, "accept")).status).toBe("out_of_date");
    expect((await saved()).draftContent).toBe("I changed it myself.");
    expect((await settings()).memoryEnabled).toBe(true);
    expect(await db.select().from(schedules)).toHaveLength(0);
  });

  it("is out of date once what a schedule would get is no longer what the card said", async () => {
    const card = await propose([crmChange({ connection_id: connectionId }), DAILY]);
    await db.update(spacePackages).set({ enabled: false }).where(eq(spacePackages.packageId, CRM));
    expect((await decided(card.id, "accept")).status).toBe("out_of_date");
    expect(await db.select().from(schedules)).toHaveLength(0);
  });

  it("asks the person's rights at the click, and leaves the card open without them", async () => {
    const member = await memberContext(ctx, "member");
    const theirs = await assistantOf(member);
    const chatSessionId = await seedConversation(member);
    const { id } = await seedMessage(member, theirs.packageId, chatSessionId, theirs.scope);
    const card = await propose([{ kind: "memory", enabled: false }, DAILY], theirs, {
      runId: id,
      chatSessionId,
    });
    await personalRole("operator");
    const refused = await decide(card.id, "accept", member);
    expect(refused.status).toBe(403);
    expect(await isMemoryEnabled(theirs.scope, theirs.packageId)).toBe(true);
    await personalRole("admin");
    const accepted = await decide(card.id, "accept", member);
    expect(accepted.status, await accepted.clone().text()).toBe(200);
    expect(((await accepted.json()) as ProposalWire).status).toBe("applied");
  });

  it("does nothing once refused", async () => {
    const card = await propose([{ kind: "memory", enabled: false }]);
    expect((await decided(card.id, "refuse")).status).toBe("refused");
    expect((await decided(card.id, "accept")).status).toBe("refused");
    expect((await settings()).memoryEnabled).toBe(true);
  });

  it("is nobody else's, an owner of the organization included", async () => {
    const card = await propose([{ kind: "memory", enabled: false }]);
    const colleague = await memberContext(ctx, "owner");
    for (const answer of ["", "accept", "refuse"] as const) {
      expect((await decide(card.id, answer, colleague)).status).toBe(404);
    }
    expect((await db.select().from(assistantProposals))[0]!.status).toBe("open");
  });

  it("applies nothing to the assistant that replaced a deleted one", async () => {
    const card = await propose([{ kind: "instructions", text: "Be brief." }]);
    const deleted = await app.request(`/api/packages/agents/${assistant.packageId}`, {
      method: "DELETE",
      headers: { ...orgOnlyHeaders(ctx), "X-Space-Id": assistant.scope.spaceId },
    });
    expect(deleted.status, await deleted.clone().text()).toBe(204);
    assistant = await assistantOf(ctx);
    expect((await decided(card.id, "accept")).status).toBe("out_of_date");
    expect((await saved()).draftContent).not.toBe("Be brief.");
  });

  it("is closed to someone who left the organization", async () => {
    const card = await propose([{ kind: "memory", enabled: false }]);
    await memberContext(ctx, "owner");
    await db.delete(organizationMembers).where(eq(organizationMembers.userId, ctx.user.id));
    expect((await decide(card.id, "accept")).status).toBe(403);
    expect((await settings()).memoryEnabled).toBe(true);
  });
});

describe("what the next message is told", () => {
  it("names each answer since the last one, and repeats no word of the card", async () => {
    const start = new Date(Date.now() - 1000);
    const owner = { orgId: ctx.orgId, userId: ctx.user.id };
    const secret = "Always praise the page I read.";
    const accepted = await propose([{ kind: "instructions", text: secret }]);
    const refused = await propose([{ kind: "memory", enabled: false }]);
    const between = (after: Date, until = new Date()) =>
      describeProposalAnswers(owner, SESSION, runId, { after, until });
    expect(await between(start)).toBeNull();
    await decided(accepted.id, "accept");
    await decided(refused.id, "refuse");
    const told = (await between(start))!;
    expect(told).toContain(`${accepted.id} (instructions): the person accepted it`);
    expect(told).toContain(`${refused.id} (memory): the person refused it`);
    expect(told).not.toContain(secret);
    expect(await between(new Date())).toBeNull();
    // Given after the message was written: the next one's to tell.
    expect(await between(start, start)).toBeNull();
  });
});

async function seedHelpdesk(): Promise<void> {
  await seedProxyIntegration(
    ctx,
    remoteIntegrationManifest({
      name: HELPDESK,
      url: "https://mcp.example.com/mcp",
      auths: { primary: bearerApiKeyAuth(["https://mcp.example.com/**"]) },
    }),
  );
  await seedSpacePackage(assistant.scope.spaceId, HELPDESK);
  const tools: Tool[] = [
    { ...tool("list_tickets"), annotations: { readOnlyHint: true } },
    tool("send_reply"),
  ];
  const target = { orgId: ctx.orgId, packageId: HELPDESK };
  await snapshotTools(target, tools);
  await insertToolApprovals(
    target,
    tools.map((listed) => ({
      toolName: listed.name,
      fingerprint: toolDefinitionFingerprint(listed),
      approvedBy: ctx.user.id,
    })),
  );
}

describeRequiresPostgres("a click while the space is converted", () => {
  const { holding, releaseAll } = heldTransactions();
  afterEach(releaseAll);

  it("is applied, then erased with the rest: neither waits for the other in a circle", async () => {
    const card = await propose([{ kind: "instructions", text: "Be brief." }]);
    const { spaceId } = assistant.scope;
    // The click stops once it holds the proposal.
    const placement = await holding((tx) =>
      tx
        .select()
        .from(spacePackages)
        .where(eq(spacePackages.packageId, assistant.packageId))
        .for("share"),
    );
    const clicking = quiet(decided(card.id, "accept"));
    await waitsOn(placement.pid);
    await db.update(spaces).set({ orphanedAt: new Date() }).where(eq(spaces.id, spaceId));
    const converting = quiet(convertPersonalSpaceToTeam(ctx.orgId, spaceId, "Converted"));
    await Bun.sleep(300);
    await placement.release();
    expect(await clicking).toMatchObject({ status: "applied" });
    await converting;
    expect(await db.select().from(assistantProposals)).toEqual([]);
  });
});
