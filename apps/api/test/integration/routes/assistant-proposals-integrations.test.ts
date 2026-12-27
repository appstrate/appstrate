// SPDX-License-Identifier: Apache-2.0

/**
 * An integration an assistant proposes for its own list: what `propose_settings` answers the model
 * that asks, and what the person's click does (`/api/orgs/{orgId}/assistant/proposals/{id}`), the
 * integration being off in their personal space or its tools not known yet. The other changes of a
 * card: `assistant-proposals.test.ts`.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { and, eq } from "drizzle-orm";
import { clearAllCachesLocally } from "@appstrate/core/cache";
import {
  parseManifestIntegrations,
  writeManifestIntegrations,
  type ManifestIntegrationEntry,
} from "@appstrate/core/dependencies";
import {
  PLACEHOLDER_ACCOUNT_ID,
  PLATFORM_INTEGRATION_ID,
  type IntegrationManifest,
} from "@appstrate/core/integration";
import type { SpaceRolePreset } from "@appstrate/core/permissions";
import {
  assistantProposals,
  auditEvents,
  integrationConnections,
  integrationPins,
  integrationToolSnapshots,
  organizations,
  orgPackageSettings,
  packages,
  runs,
  schedules,
  spacePackages,
} from "@appstrate/db/schema";
import { forgetProtocolEras } from "@appstrate/mcp-transport/testing";
import type { Assistant } from "../../../src/services/assistant/assistant.ts";
import type { ProposalWire } from "../../../src/services/assistant/proposals.ts";
import { _setRemoteToolTimeoutsForTesting } from "../../../src/services/credential-proxy/remote-tools.ts";
import { buildRunTools } from "../../../src/services/run-tools-mcp.ts";
import { holdRunTreeScope } from "../../../src/services/run-tree.ts";
import { getTestApp } from "../../helpers/app.ts";
import { assistantOf } from "../../helpers/assistant.ts";
import {
  createTestContext,
  memberContext,
  orgOnlyHeaders,
  type TestContext,
} from "../../helpers/auth.ts";
import { bearerApiKeyAuth, seedProxyConnection } from "../../helpers/credential-proxy-fixtures.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { startFakeMcpServer, type FakeMcpServer } from "../../helpers/fake-mcp-server.ts";
import { holdDeadline } from "../../helpers/held-deadline.ts";
import {
  apiIntegrationManifest,
  localIntegrationManifest,
  remoteIntegrationManifest,
} from "../../helpers/integration-manifests.ts";
import { seedConversation, seedMessage } from "../../helpers/message-fixtures.ts";
import { registerTestPlatformApp } from "../../helpers/platform-app.ts";
import { seedDefaultOrgModel } from "../../helpers/run-connection-fixtures.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import {
  seedPackage,
  seedPublishedVersion,
  seedSpace,
  seedSpacePackage,
} from "../../helpers/seed.ts";
import { allowLoopbackOAuthEgress } from "../../helpers/strict-authorization-server.ts";
import {
  insertToolBlocks,
  orgPolicyTarget,
  snapshotTools,
  tool,
} from "../../helpers/tool-policy.ts";

const app = getTestApp();
await registerTestPlatformApp();

const CRM = "@acme/crm";
const DOCS = "@acme/docs";
const TOKEN = "tok-live-123";

let owner: TestContext;
/** A member of the organization, whose assistant proposes. */
let member: TestContext;
let assistant: Assistant;
let personal: string;
let run: Parameters<typeof buildRunTools>[0];
let uninstall: () => void;
let release: () => void;
let restoreEgress: () => void;
let server: FakeMcpServer;

beforeAll(() => {
  restoreEgress = allowLoopbackOAuthEgress();
  server = startFakeMcpServer({ tools: ["find_page", "write_page"], bearer: TOKEN });
});
afterAll(() => {
  server.stop();
  restoreEgress();
});

beforeEach(async () => {
  await truncateAll();
  await clearAllCachesLocally();
  forgetProtocolEras();
  server.requests.length = 0;
  uninstall = await installRuntimeBoundSystemPackages();
  owner = await createTestContext({ orgSlug: "acme" });
  member = await memberContext(owner, "member", "builder");
  assistant = await assistantOf(member);
  personal = assistant.scope.spaceId;
  const chatSessionId = await seedConversation(member);
  const row = await seedMessage(member, assistant.packageId, chatSessionId, { spaceId: personal });
  run = {
    ...row,
    packageId: assistant.packageId,
    ofAssistant: true,
    messageSessionId: chatSessionId,
  };
  release = hold(["propose_settings", "invoke_operation"]);
  await seedDefaultOrgModel(owner);
});
afterEach(() => {
  release();
  uninstall();
});

/** What the message holds of the platform's tools, until released. */
const hold = (tools: string[]) =>
  holdRunTreeScope(run.id, {
    tools: new Map([[PLATFORM_INTEGRATION_ID, new Set(tools)]]),
    apiAccess: new Map(),
  });

const auths = { primary: bearerApiKeyAuth(["https://crm.example.com/**"]) };
const crm = () =>
  apiIntegrationManifest({
    name: CRM,
    displayName: "CRM",
    auths,
    apiCall: { authKey: "primary" },
  });
/** A remote integration that declares no tool: `open`, the platform lets those it lists be used. */
const docs = ({ url = server.url, withAuth = true, open = true } = {}) =>
  remoteIntegrationManifest({
    name: DOCS,
    displayName: "Docs",
    url,
    allowUndeclaredTools: open,
    ...(withAuth ? { auths: { primary: bearerApiKeyAuth([`${new URL(url).origin}/**`]) } } : {}),
  });

/** A published integration at home in `homeSpaceId`, its row there on or off; none when `null`. */
async function seedIntegration(
  manifest: IntegrationManifest,
  { homeSpaceId = personal, enabled = false as boolean | null } = {},
) {
  await seedPackage({
    id: manifest.name,
    orgId: member.orgId,
    homeSpaceId,
    type: "integration",
    draftManifest: manifest,
  });
  await seedPublishedVersion(manifest.name, "1.0.0");
  if (enabled !== null) await seedSpacePackage(homeSpaceId, manifest.name, { enabled });
}

const connect = (id: string, accountId?: string, authKey = "primary") =>
  seedProxyConnection(
    { ...member, defaultSpaceId: personal },
    id,
    authKey,
    { token: TOKEN },
    accountId,
  );
const expire = (connectionId: string) =>
  db
    .update(integrationConnections)
    .set({ needsReconnection: true })
    .where(eq(integrationConnections.id, connectionId));
/** The person's own choice of accounts for an integration of their assistant, or the space's. */
const choose = (
  integrationId: string,
  connectionIds: string[],
  userId: string | null = member.user.id,
) =>
  db.insert(integrationPins).values({
    spaceId: personal,
    packageId: assistant.packageId,
    integrationId,
    connectionIds,
    userId,
  });

type Change = Record<string, unknown>;
const add = (id: string, tools: string[], more: Change = {}): Change => ({
  kind: "integration",
  action: "set",
  id,
  tools,
  ...more,
});
const DAILY: Change = {
  kind: "schedule",
  action: "create",
  name: "Morning",
  request: "Sum up the new leads",
  cron_expression: "0 8 * * *",
  timezone: "America/Toronto",
};

/** `propose_settings` as the assistant's message calls it. */
async function call(...changes: Change[]) {
  const { handler } = buildRunTools(run, { hosted: true }).find(
    ({ descriptor }) => descriptor.name === "propose_settings",
  )!;
  const result = await handler({ changes, reason: "They asked for it" }, {
    signal: new AbortController().signal,
  } as Parameters<typeof handler>[1]);
  const [first] = result.content;
  return { failed: result.isError === true, text: first?.type === "text" ? first.text : "" };
}

/** What the model is told when no card is made. */
async function refusalOf(...changes: Change[]): Promise<string> {
  const { failed, text } = await call(...changes);
  expect(failed, text).toBe(true);
  expect(await db.select().from(assistantProposals)).toEqual([]);
  return text;
}

const answer = (id: string, verb: "" | "/accept" = "/accept") =>
  app.request(`/api/orgs/${member.orgId}/assistant/proposals/${id}${verb}`, {
    method: verb ? "POST" : "GET",
    headers: orgOnlyHeaders(member),
  });

async function wire(res: Response): Promise<ProposalWire> {
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as ProposalWire;
}

/** The card the person reads of `changes`. */
async function cardOf(...changes: Change[]): Promise<ProposalWire> {
  const { failed, text } = await call(...changes);
  expect(failed, text).toBe(false);
  return wire(await answer((JSON.parse(text) as { proposal_id: string }).proposal_id, ""));
}
const accepted = async ({ id }: ProposalWire) => (await wire(await answer(id))).status;

const placement = async (id: string) =>
  (
    await db
      .select()
      .from(spacePackages)
      .where(and(eq(spacePackages.packageId, id), eq(spacePackages.spaceId, personal)))
  )[0];
const manifestOf = async () => {
  const [row] = await db.select().from(packages).where(eq(packages.id, assistant.packageId));
  return row!.draftManifest as Record<string, unknown>;
};
const list = async () => parseManifestIntegrations(await manifestOf());
const listed = async () => (await list()).map(({ id }) => id);
/** The person puts an integration on the list themselves, on the assistant's page. */
async function putOnList(entry: Pick<ManifestIntegrationEntry, "id" | "tools" | "api_access">) {
  const draftManifest = await manifestOf();
  writeManifestIntegrations(draftManifest, [...(await list()), { version: "^1.0.0", ...entry }]);
  await db.update(packages).set({ draftManifest }).where(eq(packages.id, assistant.packageId));
}
const activations = () =>
  db.select().from(auditEvents).where(eq(auditEvents.action, "package.activated"));

describe("an integration that is off in the personal space", () => {
  it("is switched on by the card that adds it, which says so, and recorded as its button does", async () => {
    await seedIntegration(crm());
    const connectionId = await connect(CRM);
    const card = await cardOf(add(CRM, ["api_call"], { connection_id: connectionId }), DAILY);
    expect(card.changes[0]).toMatchObject({
      kind: "integration",
      id: CRM,
      switches_on: true,
      before: null,
      after: { accounts: [{ id: connectionId }] },
    });
    // Nothing is written before the click.
    expect((await placement(CRM))!.enabled).toBe(false);

    expect(await accepted(card)).toBe("applied");
    expect((await placement(CRM))!.enabled).toBe(true);
    expect(await listed()).toContain(CRM);
    // The schedule of the same card gets the integration it needs.
    expect((await db.select().from(schedules))[0]).toMatchObject({
      connectionOverrides: { [CRM]: [connectionId] },
    });
    expect(await activations()).toMatchObject([
      {
        resourceType: "package",
        resourceId: CRM,
        after: { spaceId: personal },
        actorId: member.user.id,
        spaceId: personal,
      },
    ]);
  });

  it("is never made required there", async () => {
    await seedIntegration(crm());
    await connect(CRM);
    await accepted(await cardOf(add(CRM, ["api_call"])));
    const [row] = await db.select().from(packages).where(eq(packages.id, assistant.packageId));
    const manifest = row!.draftManifest as { integrations_configuration: Record<string, object> };
    expect(manifest.integrations_configuration[CRM]).not.toHaveProperty("required");
  });

  it("is one of the platform nobody switched on in that space yet", async () => {
    await seedPackage({
      id: CRM,
      orgId: null,
      homeSpaceId: null,
      source: "system",
      type: "integration",
      draftManifest: crm(),
    });
    await seedPublishedVersion(CRM, "1.0.0");
    await connect(CRM);
    expect(await placement(CRM)).toBeUndefined();
    const card = await cardOf(add(CRM, ["api_call"]));
    expect(card.changes[0]).toMatchObject({ switches_on: true });
    expect(await accepted(card)).toBe("applied");
    expect((await placement(CRM))!.enabled).toBe(true);
    expect(await activations()).toHaveLength(1);
  });

  it("stays off when another change of the card fails", async () => {
    await seedIntegration(crm());
    await connect(CRM);
    const card = await cardOf(add(CRM, ["api_call"]), { kind: "instructions", text: "Be brief." });
    // Refused by the last write of the acceptance, the integration switched on before it.
    await db.execute(
      `CREATE FUNCTION refuse_applied() RETURNS trigger LANGUAGE plpgsql AS
       $$ BEGIN IF NEW.status = 'applied' THEN RAISE EXCEPTION 'refused'; END IF; RETURN NEW; END $$`,
    );
    await db.execute(
      `CREATE TRIGGER refuse_applied BEFORE UPDATE ON assistant_proposals
       FOR EACH ROW EXECUTE FUNCTION refuse_applied()`,
    );
    try {
      expect((await answer(card.id)).status).toBe(500);
    } finally {
      await db.execute(`DROP FUNCTION refuse_applied() CASCADE`);
    }
    expect((await placement(CRM))!.enabled).toBe(false);
    expect(await listed()).not.toContain(CRM);
    expect(await activations()).toEqual([]);
    expect(await accepted(card)).toBe("applied");
    expect(await activations()).toHaveLength(1);
  });

  it("stays off when the card is refused", async () => {
    await seedIntegration(crm());
    await connect(CRM);
    const { id } = await cardOf(add(CRM, ["api_call"]));
    const refused = await app.request(
      `/api/orgs/${member.orgId}/assistant/proposals/${id}/refuse`,
      { method: "POST", headers: orgOnlyHeaders(member) },
    );
    expect((await wire(refused)).status).toBe("refused");
    expect((await placement(CRM))!.enabled).toBe(false);
  });

  it("is applied, and recorded once, when the person switched it on themselves meanwhile", async () => {
    await seedIntegration(crm());
    await connect(CRM);
    const card = await cardOf(add(CRM, ["api_call"]));
    const pressed = await app.request(`/api/spaces/${personal}/packages`, {
      method: "POST",
      headers: { ...orgOnlyHeaders(member), "Content-Type": "application/json" },
      body: JSON.stringify({ packageId: CRM }),
    });
    expect(pressed.ok, await pressed.clone().text()).toBe(true);
    expect(await accepted(card)).toBe("applied");
    expect(await activations()).toHaveLength(1);
  });
});

describe("an integration that is on", () => {
  it("has no line about it, and its activation is not recorded", async () => {
    await seedIntegration(crm(), { enabled: true });
    await connect(CRM);
    const card = await cardOf(add(CRM, ["api_call"]));
    expect(card.changes[0]).not.toHaveProperty("switches_on");
    expect(await accepted(card)).toBe("applied");
    expect(await activations()).toEqual([]);
  });

  it("applies a card stored with the bare lines of a change", async () => {
    await seedIntegration(crm(), { enabled: true });
    const connectionId = await connect(CRM);
    const { id } = await cardOf(add(CRM, ["api_call"]));
    const changes = [
      {
        request: add(CRM, ["api_call"], { access: "read" }),
        shown: {
          kind: "integration",
          id: CRM,
          before: null,
          after: {
            id: CRM,
            display_name: "CRM",
            tools: [{ name: "api_call", writes: false }],
            api_access: { methods: ["GET", "HEAD"] },
            accounts: [{ id: connectionId, label: "acct-1", account_id: "acct-1" }],
          },
        },
      },
    ];
    await db.update(assistantProposals).set({ changes }).where(eq(assistantProposals.id, id));
    expect((await wire(await answer(id))).status).toBe("applied");
  });

  it("makes the card out of date when it is switched off meanwhile: the card did not say so", async () => {
    await seedIntegration(crm(), { enabled: true });
    await connect(CRM);
    const card = await cardOf(add(CRM, ["api_call"]));
    await db.update(spacePackages).set({ enabled: false }).where(eq(spacePackages.packageId, CRM));
    expect(await accepted(card)).toBe("out_of_date");
    expect((await placement(CRM))!.enabled).toBe(false);
  });

  it("is added from a team space the person uses it in, placed in theirs by nobody", async () => {
    await seedIntegration(crm(), { homeSpaceId: member.defaultSpaceId, enabled: true });
    await connect(CRM);
    const card = await cardOf(add(CRM, ["api_call"]));
    expect(card.changes[0]).not.toHaveProperty("switches_on");
    expect(await accepted(card)).toBe("applied");
  });
});

describe("an integration the person could not switch on", () => {
  it("is refused as one that does not exist", async () => {
    const board = await seedSpace({ orgId: member.orgId, name: "Board", visibility: "private" });
    await seedIntegration(crm(), { homeSpaceId: board.id, enabled: true });
    const hidden = await refusalOf(add(CRM, ["api_call"]));
    const unknown = await refusalOf(add("@acme/no-such", ["api_call"]));
    expect(hidden.replace("crm", "no-such")).toBe(unknown);
    expect(hidden).toContain("`search` lists those they can");
  });

  it("makes the card out of date when it is taken from them meanwhile", async () => {
    await seedIntegration(crm(), { homeSpaceId: member.defaultSpaceId, enabled: true });
    await connect(CRM);
    const card = await cardOf(add(CRM, ["api_call"]));
    const board = await seedSpace({ orgId: member.orgId, name: "Board", visibility: "private" });
    await db.update(packages).set({ homeSpaceId: board.id }).where(eq(packages.id, CRM));
    await db.delete(spacePackages).where(eq(spacePackages.packageId, CRM));
    expect(await accepted(card)).toBe("out_of_date");
    expect(await listed()).not.toContain(CRM);
  });
});

describe("what the organization blocks", () => {
  it("is a tool no card gives", async () => {
    await seedIntegration(docs());
    await connect(DOCS);
    await insertToolBlocks(orgPolicyTarget(member, DOCS), ["write_page"]);
    const told = await refusalOf(add(DOCS, ["write_page"], { access: "write" }));
    expect(told).toContain("Not usable: write_page");
    expect(told).toContain("find_page");
  });

  it("is an account of the person's made elsewhere, through which no server is listed", async () => {
    await seedIntegration(docs());
    const connectionId = await connect(DOCS);
    await db
      .update(integrationConnections)
      .set({ spaceId: null, originSpaceId: member.defaultSpaceId });
    await db
      .insert(orgPackageSettings)
      .values({ orgId: member.orgId, packageId: DOCS, blockUserConnections: true });
    expect(await refusalOf(add(DOCS, ["find_page"]))).toContain("No account serves it");
    expect(await refusalOf(add(DOCS, ["find_page"], { connection_id: connectionId }))).toContain(
      "not an account",
    );
    expect(server.requests).toEqual([]);
  });
});

describe("an integration whose tools are not known", () => {
  const snapshots = () => db.select().from(integrationToolSnapshots);

  it("sends the model to the connect card first when no account serves it", async () => {
    await seedIntegration(docs());
    const told = await refusalOf(add(DOCS, ["find_page"]));
    expect(told.indexOf("`initiateIntegrationConnect`")).toBeGreaterThan(0);
    expect(told.indexOf("`propose_settings`")).toBeGreaterThan(
      told.indexOf("`initiateIntegrationConnect`"),
    );
    expect(server.requests).toEqual([]);
  });

  it("offers no connect card without `invoke_operation`: the person connects first", async () => {
    release = hold(["propose_settings"]);
    await seedIntegration(docs());
    const told = await refusalOf(add(DOCS, ["find_page"]));
    expect(told).toContain("on the integration's page in their personal space, then propose");
    expect(told).not.toContain("initiateIntegrationConnect");
  });

  it("is proposed from a conversation limited to another space, once connected outside it", async () => {
    await seedIntegration(docs());
    await db
      .update(runs)
      .set({
        platformCeiling: {
          permissions: null,
          spaceIds: [member.defaultSpaceId],
          chatSessionId: run.messageSessionId!,
        },
      })
      .where(eq(runs.id, run.id));
    const told = await refusalOf(add(DOCS, ["find_page"]));
    expect(told).toContain("limited to other spaces");
    expect(told).not.toContain("initiateIntegrationConnect");
    expect(server.requests).toEqual([]);

    await connect(DOCS);
    const card = await cardOf(add(DOCS, ["find_page"], { access: "write" }));
    expect(card.changes[0]).toMatchObject({ switches_on: true });
    expect(await accepted(card)).toBe("applied");
  });

  it("has its server listed by the proposal once an account is connected, though it is off", async () => {
    await seedIntegration(docs());
    const connectionId = await connect(DOCS);
    // The refusal gives the names; the next proposal reads them where every listing is recorded.
    expect(await refusalOf(add(DOCS, ["search"]))).toContain("find_page, write_page");
    expect(await snapshots()).toMatchObject([{ packageId: DOCS, connectionId }]);
    const asked = server.requests.length;
    expect(asked).toBeGreaterThan(0);
    // Never a call of a tool.
    expect(server.requests.some(({ body }) => body.includes("tools/call"))).toBe(false);

    const card = await cardOf(add(DOCS, ["find_page"], { access: "write" }));
    expect(card.changes[0]).toMatchObject({
      switches_on: true,
      after: { tools: [{ name: "find_page", writes: true }], accounts: [{ id: connectionId }] },
    });
    expect(server.requests).toHaveLength(asked);
    // The click reads what is recorded: it reaches no server.
    expect(await accepted(card)).toBe("applied");
    expect(server.requests).toHaveLength(asked);
  });

  it("has it listed through the account the proposal names", async () => {
    await seedIntegration(docs());
    await seedProxyConnection(
      { ...member, defaultSpaceId: personal },
      DOCS,
      "primary",
      { token: "wrong" },
      "old",
    );
    const connectionId = await connect(DOCS);
    const card = await cardOf(
      add(DOCS, ["find_page"], { access: "write", connection_id: connectionId }),
    );
    expect(card.changes[0]).toMatchObject({ after: { accounts: [{ id: connectionId }] } });
    expect(
      server.requests.every(({ headers }) => headers.get("authorization") === `Bearer ${TOKEN}`),
    ).toBe(true);
  });

  it("has it listed without an account when none is needed", async () => {
    const open = startFakeMcpServer({ tools: ["find_page"] });
    try {
      await seedIntegration(docs({ url: open.url, withAuth: false }));
      const card = await cardOf(add(DOCS, ["find_page"], { access: "write" }));
      expect(card.changes[0]).toMatchObject({ switches_on: true, after: { accounts: [] } });
    } finally {
      open.stop();
    }
  });

  it("tells the model when its server does not answer in time", async () => {
    const deadline = holdDeadline();
    _setRemoteToolTimeoutsForTesting({ listingMs: deadline.ms });
    const slow = startFakeMcpServer({
      tools: ["find_page"],
      hold: { method: "initialize", arrived: deadline.pass, until: new Promise(() => {}) },
    });
    try {
      await seedIntegration(docs({ url: slow.url }));
      await connect(DOCS);
      expect(await refusalOf(add(DOCS, ["find_page"]))).toContain("could not be listed");
      expect(await snapshots()).toEqual([]);
    } finally {
      slow.stop();
      _setRemoteToolTimeoutsForTesting();
      deadline.restore();
    }
  });

  it("tells the model when its server refuses the account", async () => {
    await seedIntegration(docs());
    await seedProxyConnection({ ...member, defaultSpaceId: personal }, DOCS, "primary", {
      token: "wrong",
    });
    expect(await refusalOf(add(DOCS, ["find_page"]))).toMatch(
      /could not be listed.*refused the connection's credential/,
    );
    expect(await snapshots()).toEqual([]);
  });

  it("says that its tools wait for an approval, whether or not they were listed before", async () => {
    await seedIntegration(docs({ open: false }));
    await connect(DOCS);
    for (const _ of ["not listed before", "listed"]) {
      expect(await refusalOf(add(DOCS, ["find_page"]))).toContain("approval");
    }
    expect(await snapshots()).toHaveLength(1);
  });

  it("sends the person to the page for a local server that declares none", async () => {
    await seedIntegration({
      ...localIntegrationManifest({ name: "@acme/box", auths }),
      tools_policy: undefined,
    });
    const told = await refusalOf(add("@acme/box", ["run"]));
    expect(told).toContain("the page of their assistant");
    expect(told).not.toContain("initiateIntegrationConnect");
  });
});

it("takes an integration whose tools are known though no account serves it yet", async () => {
  await seedIntegration(docs());
  await snapshotTools({ orgId: member.orgId, packageId: DOCS }, [tool("find_page")]);
  const card = await cardOf(add(DOCS, ["find_page"], { access: "write" }));
  expect(card.changes[0]).toMatchObject({ switches_on: true, after: { accounts: [] } });
  expect(await accepted(card)).toBe("applied");
  expect(server.requests).toEqual([]);
});

describe("an integration several accounts could serve", () => {
  it("is proposed with the one to use, which the refusal lists", async () => {
    await seedIntegration(crm());
    const sales = await connect(CRM, "sales@acme.test");
    const support = await connect(CRM, "support@acme.test");
    const told = await refusalOf(add(CRM, ["api_call"]));
    expect(told).toContain("Several accounts could serve");
    expect(told).toContain("`connection_id`");
    expect(told).toContain(`'${sales}' (sales@acme.test)`);
    expect(told).toContain(`'${support}' (support@acme.test)`);
    await db
      .update(integrationConnections)
      .set({ needsReconnection: true })
      .where(eq(integrationConnections.id, sales));
    expect(await refusalOf(add(CRM, ["api_call"]))).toContain(
      "(sales@acme.test, to reconnect first)",
    );

    const card = await cardOf(add(CRM, ["api_call"], { connection_id: support }));
    expect(card.changes[0]).toMatchObject({ after: { accounts: [{ id: support }] } });
    expect(await accepted(card)).toBe("applied");
  });

  it("is refused alike before its server is listed: no account says which to list it by", async () => {
    await seedIntegration(docs());
    await connect(DOCS, "sales@acme.test");
    await connect(DOCS, "support@acme.test");
    expect(await refusalOf(add(DOCS, ["find_page"]))).toContain("Several accounts could serve");
    expect(server.requests).toEqual([]);
  });

  it("needs none named once the person chose one", async () => {
    await seedIntegration(crm());
    const sales = await connect(CRM, "sales@acme.test");
    await connect(CRM, "support@acme.test");
    await choose(CRM, [sales]);
    const card = await cardOf(add(CRM, ["api_call"]));
    expect(card.changes[0]).toMatchObject({ after: { accounts: [{ id: sales }] } });
  });

  it("makes the card out of date when the second is connected meanwhile", async () => {
    await seedIntegration(crm());
    await connect(CRM, "sales@acme.test");
    const card = await cardOf(add(CRM, ["api_call"]));
    await connect(CRM, "support@acme.test");
    expect(await accepted(card)).toBe("out_of_date");
  });
});

describe("an integration on the list already, changed with no `access`", () => {
  const entry = async (id: string) => (await list()).find((item) => item.id === id);

  it("keeps its writing when the card only switches it on", async () => {
    await seedIntegration(crm());
    await connect(CRM);
    await putOnList({ id: CRM, tools: ["api_call"] });
    const { tools: _named, ...switchedOn } = add(CRM, []);
    const card = await cardOf(switchedOn);
    const held = { tools: [{ name: "api_call", writes: true }], api_access: null };
    expect(card.changes[0]).toMatchObject({ switches_on: true, before: held, after: held });
    expect(await accepted(card)).toBe("applied");
    expect(await entry(CRM)).toMatchObject({ tools: ["api_call"] });
    expect((await entry(CRM))!.api_access).toBeUndefined();
  });

  it("keeps the limit the person set when the card only chooses the account", async () => {
    await seedIntegration(crm(), { enabled: true });
    await connect(CRM, "sales@acme.test");
    const support = await connect(CRM, "support@acme.test");
    const api_access = {
      methods: ["GET" as const, "POST" as const],
      uris: ["https://crm.example.com/leads/**"],
    };
    await putOnList({ id: CRM, tools: ["api_call"], api_access });
    const card = await cardOf(add(CRM, ["api_call"], { connection_id: support }));
    expect(card.changes[0]).toMatchObject({ after: { api_access, accounts: [{ id: support }] } });
    expect(await accepted(card)).toBe("applied");
    expect((await entry(CRM))!.api_access).toEqual(api_access);

    // Said in full, each keeps its meaning.
    const [read] = (await cardOf(add(CRM, ["api_call"], { access: "read" }))).changes;
    expect(read).toMatchObject({
      after: { api_access: { methods: ["GET", "HEAD"], uris: api_access.uris } },
    });
    const [write] = (await cardOf(add(CRM, ["api_call"], { access: "write" }))).changes;
    expect(write).toMatchObject({ after: { api_access: { uris: api_access.uris } } });
  });

  it("is told to ask for reading alone when direct calls are what it gains", async () => {
    await seedIntegration(crm(), { enabled: true });
    await connect(CRM);
    await putOnList({ id: CRM, tools: [] });
    const asked = add(CRM, ["api_call"]);
    expect(await refusalOf(asked)).toContain("`api_call` is added for GET and HEAD alone");
    const [read] = (await cardOf({ ...asked, access: "read" })).changes;
    expect(read).toMatchObject({ after: { api_access: { methods: ["GET", "HEAD"] } } });
  });

  it("keeps every tool of a list of all of them, once the account to list them by is chosen", async () => {
    await seedIntegration(docs(), { enabled: true });
    await connect(DOCS, "sales@acme.test");
    const support = await connect(DOCS, "support@acme.test");
    await putOnList({ id: DOCS, tools: "*" });
    const { tools: _named, ...chosen } = add(DOCS, [], { connection_id: support });
    const card = await cardOf(chosen);
    expect(card.changes[0]).toMatchObject({
      after: {
        tools: expect.arrayContaining([{ name: "write_page", writes: true }]),
        accounts: [{ id: support }],
      },
    });
  });
});

describe("an account that no longer signs in", () => {
  it("is to be reconnected, not replaced, and no server is listed by it", async () => {
    await seedIntegration(docs());
    const dead = await connect(DOCS, "sales@acme.test");
    await expire(dead);
    const asked = add(DOCS, ["find_page"], { access: "write" });
    const told = await refusalOf(asked);
    expect(told).toContain("reconnect it (`initiateIntegrationConnect`");
    expect(told).toContain(dead);
    expect(told).not.toContain("connect one");

    // Another one signs in: the one named is told of alike.
    const live = await connect(DOCS, "support@acme.test");
    const several = await refusalOf(asked);
    expect(several).toContain(`'${dead}' (sales@acme.test, to reconnect first)`);
    expect(several).toContain(`'${live}' (support@acme.test)`);
    expect(await refusalOf({ ...asked, connection_id: dead })).toBe(told);
    expect(server.requests).toEqual([]);
    expect((await cardOf({ ...asked, connection_id: live })).changes[0]).toMatchObject({
      after: { accounts: [{ id: live }] },
    });
  });
});

describe("an account that no longer signs in and that nothing identifies", () => {
  /** Accounts of one person bear distinct labels. */
  async function unidentified(label: string) {
    const id = await connect(DOCS, label);
    await db
      .update(integrationConnections)
      .set({ accountId: PLACEHOLDER_ACCOUNT_ID })
      .where(eq(integrationConnections.id, id));
    return id;
  }

  it("is to be replaced, and is no choice beside another", async () => {
    await seedIntegration(docs());
    const dead = await unidentified("first key");
    await expire(dead);
    const asked = add(DOCS, ["find_page"], { access: "write" });
    const told = await refusalOf(asked);
    expect(told).toContain("connect another");
    expect(told).toContain("the `connection_id` of the new account");
    expect(told).not.toContain(dead);

    const other = await unidentified("second key");
    await expire(other);
    expect(await refusalOf(asked)).toContain("None of its accounts signs in any more: offer");

    const live = await unidentified("third key");
    for (const [change, why] of [
      [asked, "none is chosen"],
      [{ ...asked, connection_id: dead }, "cannot be reconnected"],
    ] as const) {
      const several = await refusalOf(change);
      expect(several).toContain(why);
      expect(several).toContain(live);
      expect(several).not.toContain(dead);
    }
    // Set by the person themselves, it is told alike.
    await choose(DOCS, [dead]);
    expect(await refusalOf(asked)).toContain("cannot be reconnected");
    expect(server.requests).toEqual([]);
    expect((await cardOf({ ...asked, connection_id: live })).changes[0]).toMatchObject({
      after: { accounts: [{ id: live }] },
    });
  });
});

it("is not proposed with an account where the space imposes its own", async () => {
  await seedIntegration(crm(), { enabled: true });
  const sales = await connect(CRM);
  await choose(CRM, [], null);
  const told = await refusalOf(add(CRM, ["api_call"], { connection_id: sales }));
  expect(told).toContain("imposes");
  expect(told).toContain("Leave `connection_id` out");
  const card = await cardOf(add(CRM, ["api_call"]));
  expect(card.changes[0]).toMatchObject({ after: { accounts: [] } });
  expect(await accepted(card)).toBe("applied");
});

it("is not proposed as set to use no account, while the person has one", async () => {
  await seedIntegration(crm());
  await choose(CRM, []);
  // Nothing to name: the card is made, and the person connects one.
  const none = await cardOf(add(CRM, ["api_call"]));
  expect(none.changes[0]).toMatchObject({ after: { accounts: [] } });
  await db.delete(assistantProposals);

  const sales = await connect(CRM);
  const told = await refusalOf(add(CRM, ["api_call"]));
  expect(told).toContain("set to use no account");
  expect(told).toContain(sales);
  const card = await cardOf(add(CRM, ["api_call"], { connection_id: sales }));
  expect(await accepted(card)).toBe("applied");
});

it("is not proposed on an account that gives none of the tools named", async () => {
  await seedIntegration(
    apiIntegrationManifest({
      name: CRM,
      auths: { ...auths, other: bearerApiKeyAuth(["https://other.example.com/**"]) },
      apiCall: { authKey: "primary" },
    }),
  );
  const wrong = await connect(CRM, "other@acme.test", "other");
  const onIt = add(CRM, ["api_call"], { connection_id: wrong });
  const alone = await refusalOf(onIt);
  expect(alone).toContain("gives none of these tools");
  expect(alone).toContain("Leave `connection_id` out");
  const right = await connect(CRM, "sales@acme.test");
  const told = await refusalOf(onIt);
  expect(told).toContain(right);
  expect(told).not.toContain(wrong);
});

describe("who may change the integrations of their assistant", () => {
  const personalRole = (personalSpacePresetRole: SpaceRolePreset) =>
    db
      .update(organizations)
      .set({ personalSpacePresetRole })
      .where(eq(organizations.id, member.orgId));

  /** The agent's page: `PATCH` of the package, whoever's assistant it is. */
  async function byItsPage() {
    const url = `/api/packages/agents/${assistant.packageId}`;
    const headers = { ...orgOnlyHeaders(member), "X-Space-Id": personal };
    const [row] = await db.select().from(packages).where(eq(packages.id, assistant.packageId));
    const read = await app.request(url, { headers });
    return app.request(url, {
      method: "PATCH",
      headers: {
        ...headers,
        "Content-Type": "application/json",
        "If-Match": read.headers.get("ETag") ?? "*",
      },
      body: JSON.stringify({ manifest: row!.draftManifest }),
    });
  }

  // `card`: an integration alone; `account`: with the account that serves it; `page`: the package.
  const RIGHTS: Record<SpaceRolePreset, { card: boolean; account: boolean; page: boolean }> = {
    admin: { card: true, account: true, page: true },
    builder: { card: true, account: true, page: true },
    operator: { card: true, account: true, page: false },
    runner: { card: true, account: true, page: false },
    viewer: { card: false, account: false, page: false },
  };
  for (const [role, may] of Object.entries(RIGHTS) as [
    SpaceRolePreset,
    (typeof RIGHTS)[SpaceRolePreset],
  ][]) {
    it(`${role} of their personal space`, async () => {
      await seedIntegration(crm());
      const connectionId = await connect(CRM);
      const alone = add(CRM, ["api_call"]);
      const withAccount = { ...alone, connection_id: connectionId };
      // Made while the person held everything, answered under the role.
      const open = await cardOf(alone);
      const openWithAccount = await cardOf(withAccount);
      await personalRole(role);
      for (const [changes, card, allowed] of [
        [alone, open, may.card],
        [withAccount, openWithAccount, may.account],
      ] as const) {
        expect((await call(changes)).failed, JSON.stringify(changes)).toBe(!allowed);
        const clicked = await answer(card.id);
        expect(clicked.status, await clicked.clone().text()).toBe(allowed ? 200 : 403);
        if (!allowed) expect((await wire(await answer(card.id, ""))).status).toBe("open");
      }
      expect((await placement(CRM))!.enabled).toBe(may.card);
      expect((await byItsPage()).status === 403).toBe(!may.page);
    });
  }

  it("takes `integrations:connect` to choose an account, and that alone", async () => {
    await seedIntegration(crm());
    const connectionId = await connect(CRM);
    expect((await cardOf(add(CRM, ["api_call"]))).required_permissions).toEqual(["agents:run"]);
    expect(
      (await cardOf(add(CRM, ["api_call"], { connection_id: connectionId }))).required_permissions,
    ).toEqual(["agents:run", "integrations:connect"]);
  });
});
