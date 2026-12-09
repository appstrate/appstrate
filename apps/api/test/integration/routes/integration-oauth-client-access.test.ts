// SPDX-License-Identifier: Apache-2.0

/**
 * The access of an integration OAuth client over HTTP (migration 0128): who may move it
 * (`PUT /api/integrations/{pkg}/oauth-clients/{id}/access`), what narrowing it does to the
 * connections it minted, how the reach of the minting client bounds where a member's connection
 * serves, what a space deletion does to the clients reaching it, and what the two client lists show
 * each caller. A client reaches its integration's home (here the default space unless a test moves
 * it) and the spaces its access names. The service rules behind it are covered by `services/integration-org-clients.test.ts`.
 * They run on tier 0: the caller's role in a space other than the request's is read before the
 * write's transaction opens, which PGlite's one connection could not otherwise serve.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { and, eq } from "drizzle-orm";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll, db } from "../../helpers/db.ts";
import {
  authHeaders,
  createTestContext,
  memberContext,
  orgOnlyHeaders,
  type TestContext,
} from "../../helpers/auth.ts";
import {
  seedAgent,
  seedApiKey,
  seedOAuthClient,
  seedPackage,
  seedSchedule,
  seedSpace,
  seedSpaceGrant,
  seedSpaceClientChoice,
  seedSpacePackage,
  seedUnreachableSpace,
  spaceClientChoice,
  WHOLE_ORG_ACCESS,
} from "../../helpers/seed.ts";
import {
  chosenSpaceIds as chosenOf,
  seedShares,
  sharedSpaceIds as sharesOf,
} from "../../helpers/connection-shares.ts";
import { expectRejectedField } from "../../helpers/body-validation.ts";
import { loopbackHeaders } from "../../helpers/loopback.ts";
import { mcpInstanceDispatchHeaders } from "../../helpers/mcp.ts";
import {
  auditEvents,
  integrationConnections,
  integrationOrgDefaults,
  integrationPins,
  integrationOauthClients,
  packages,
  schedules,
  spaces,
} from "@appstrate/db/schema";
import type { IntegrationManifest } from "@appstrate/core/integration";
import { __resetSystemIntegrationsForTest } from "../../../src/services/integration-client-registry.ts";

const app = getTestApp();

const INTEGRATION = "@myorg/gmail";
const BASE = `/api/integrations/${INTEGRATION}`;
const CLIENTS = `${BASE}/auths/google/clients`;

const manifest = {
  type: "integration",
  schema_version: "0.1",
  name: INTEGRATION,
  version: "0.1.0",
  display_name: "Gmail",
  description: "Gmail integration",
  source: {
    kind: "local",
    server: {
      type: "node",
      entry_point: "server/index.js",
      mcp_config: { command: "node", args: ["server/index.js"] },
    },
  },
  auths: {
    google: {
      type: "oauth2",
      authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
      token_endpoint: "https://oauth2.googleapis.com/token",
      required_scopes: ["openid", "email"],
      authorized_uris: ["https://www.googleapis.com/**"],
      delivery: {
        http: { in: "header", name: "Authorization", prefix: "Bearer ", value: "{$credential.x}" },
      },
    },
  },
} as unknown as IntegrationManifest;

interface Access {
  all_personal_spaces: boolean;
  all_team_spaces: boolean;
  space_ids: string[];
}
const HOME_ONLY: Access = { all_personal_spaces: false, all_team_spaces: false, space_ids: [] };
const WHOLE_ORG: Access = { all_personal_spaces: true, all_team_spaces: true, space_ids: [] };
const ALL_ACTIONS = ["edit", "delete", "manage_access"];

interface ListedClient {
  client_ref: string;
  access: Access;
  connection_count?: number;
  default_in_space_ids?: string[];
  allowed_actions: string[];
  default_in_use: boolean;
}
interface ClientList {
  data: ListedClient[];
  default: { client_ref: string; inherited: boolean } | null;
  automatic: { client_ref: string } | null;
  org_default_ref: string | null;
}

let ctx: TestContext;
let spaceB: string;
let spaceC: string;

beforeEach(async () => {
  await truncateAll();
  __resetSystemIntegrationsForTest();
  ctx = await createTestContext({ orgSlug: "myorg" });
  await seedPackage({
    id: INTEGRATION,
    orgId: ctx.orgId,
    type: "integration",
    source: "local",
    draftManifest: manifest,
  });
  spaceB = (await seedSpace({ orgId: ctx.orgId, name: "B" })).id;
  spaceC = (await seedSpace({ orgId: ctx.orgId, name: "C" })).id;
  for (const spaceId of [ctx.defaultSpaceId, spaceB, spaceC]) {
    await seedSpacePackage(spaceId, INTEGRATION);
  }
});

afterEach(() => __resetSystemIntegrationsForTest());

const asSpace = (spaceId: string, who: TestContext = ctx) => ({
  ...authHeaders(who),
  "X-Space-Id": spaceId,
  "Content-Type": "application/json",
});

/** The integration homed in `spaceId`: its clients reach it instead of the default space. */
async function homeIntegrationIn(spaceId: string): Promise<void> {
  await db.update(packages).set({ homeSpaceId: spaceId }).where(eq(packages.id, INTEGRATION));
}

/** A client of the integration, reaching its home and `access`. */
function seedClient(
  clientId: string,
  opts: {
    access?: Parameters<typeof seedOAuthClient>[0]["access"];
    isDefault?: boolean;
  } = {},
): Promise<string> {
  return seedOAuthClient({
    orgId: ctx.orgId,
    integrationId: INTEGRATION,
    authKey: "google",
    clientId,
    ...opts,
  });
}

/** An org-scoped connection of `userId` made from `originSpaceId`, minted by `clientRef`. */
async function seedConnection(opts: {
  clientRef: string;
  userId?: string;
  originSpaceId?: string;
  label?: string;
  sharedSpaceIds?: string[];
}): Promise<string> {
  const [row] = await db
    .insert(integrationConnections)
    .values({
      integrationId: INTEGRATION,
      authKey: "google",
      accountId: `acct-${crypto.randomUUID()}`,
      label: opts.label ?? "Connexion 1",
      orgId: ctx.orgId,
      spaceId: null,
      originSpaceId: opts.originSpaceId ?? ctx.defaultSpaceId,
      userId: opts.userId ?? ctx.user.id,
      credentialsEncrypted: "enc",
      clientRef: opts.clientRef,
    })
    .returning({ id: integrationConnections.id });
  await seedShares(row!.id, opts.sharedSpaceIds ?? []);
  return row!.id;
}

const putAccess = (
  clientId: string,
  body: unknown,
  headers: Record<string, string> = asSpace(ctx.defaultSpaceId),
) =>
  app.request(`${BASE}/oauth-clients/${clientId}/access`, {
    method: "PUT",
    headers,
    body: JSON.stringify(body),
  });

/** The ids of the connections the request space lists. */
const listIn = async (spaceId: string) => {
  const res = await app.request(`${BASE}/connections`, { headers: asSpace(spaceId) });
  expect(res.status).toBe(200);
  return ((await res.json()) as { data: Array<{ id: string }> }).data.map((c) => c.id);
};

const clientRow = async (id: string) =>
  (await db.select().from(integrationOauthClients).where(eq(integrationOauthClients.id, id)))[0];

describe("PUT /oauth-clients/{id}/access: the body", () => {
  it("is strict: an unknown field is a 400 naming it", async () => {
    const client = await seedClient("app");
    const res = await putAccess(client, { ...HOME_ONLY, shared: true });
    await expectRejectedField(res, "shared");
    expect(await chosenOf(client)).toEqual([]);
  });

  it("is the complete state: a missing field is a 400", async () => {
    const client = await seedClient("app");
    await expectRejectedField(
      await putAccess(client, { all_personal_spaces: false, all_team_spaces: false }),
      "space_ids",
    );
    await expectRejectedField(
      await putAccess(client, { all_team_spaces: false, space_ids: [] }),
      "all_personal_spaces",
    );
    await expectRejectedField(
      await putAccess(client, { all_personal_spaces: false, space_ids: [] }),
      "all_team_spaces",
    );
  });

  it("refuses a repeated space in space_ids (400)", async () => {
    const client = await seedClient("app");
    const res = await putAccess(client, { ...HOME_ONLY, space_ids: [spaceB, spaceB] });
    expect(res.status).toBe(400);
    expect(await chosenOf(client)).toEqual([]);
  });

  it("refuses the home and a personal space it sees (400), and answers 404 to a space it does not see, whatever it is", async () => {
    const client = await seedClient("app");
    const own = await seedSpace({
      orgId: ctx.orgId,
      name: "Mine",
      ownerUserId: ctx.user.id,
      visibility: "private",
    });
    const strangers = await seedSpace({
      orgId: ctx.orgId,
      name: "Personal",
      ownerUserId: (await memberContext(ctx, "member")).user.id,
      visibility: "private",
    });
    for (const [spaceId, status] of [
      [ctx.defaultSpaceId, 400],
      [own.id, 400],
      [strangers.id, 404],
      ["spc_unknown", 404],
    ] as const) {
      const res = await putAccess(client, { ...HOME_ONLY, space_ids: [spaceId] });
      expect([spaceId, res.status]).toEqual([spaceId, status]);
      // As the package and connection doors: a field problem on `space_ids`, coded by the defect.
      if (status === 400) {
        const code = spaceId === ctx.defaultSpaceId ? "home_space" : "personal_space";
        expect(await res.json()).toMatchObject({
          code: "validation_failed",
          errors: [{ field: "space_ids[0]", code }],
        });
      }
    }
    expect(await chosenOf(client)).toEqual([]);
  });

  it("replaces the axes and the chosen spaces together and answers 200 with the access", async () => {
    const client = await seedClient("app", { access: { spaceIds: [spaceB] } });
    const res = await putAccess(client, {
      all_personal_spaces: true,
      all_team_spaces: false,
      space_ids: [spaceC],
    });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await res.json()).toEqual({
      all_personal_spaces: true,
      all_team_spaces: false,
      space_ids: [spaceC],
    });
    expect(await clientRow(client)).toMatchObject({
      allPersonalSpaces: true,
      allTeamSpaces: false,
    });
    expect(await chosenOf(client)).toEqual([spaceC]);
  });

  it("refuses space_ids beside the team axis (400 on space_ids) and writes nothing", async () => {
    const client = await seedClient("app", { access: { spaceIds: [spaceC] } });
    const res = await putAccess(client, {
      all_personal_spaces: false,
      all_team_spaces: true,
      space_ids: [spaceB],
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code: string; errors: { field: string }[] };
    expect(body.code).toBe("validation_failed");
    expect(body.errors.map((e) => e.field)).toEqual(["space_ids"]);
    expect(await chosenOf(client)).toEqual([spaceC]);
    expect(await clientRow(client)).toMatchObject({ allTeamSpaces: false });
  });

  it("turning the team axis on clears the chosen spaces", async () => {
    const client = await seedClient("app", { access: { spaceIds: [spaceB, spaceC] } });
    const res = await putAccess(client, { ...HOME_ONLY, all_team_spaces: true });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await res.json()).toEqual({
      all_personal_spaces: false,
      all_team_spaces: true,
      space_ids: [],
    });
    expect(await chosenOf(client)).toEqual([]);
  });

  it("leaving the team axis keeps exactly the spaces the body names", async () => {
    const client = await seedClient("app", { access: { allTeamSpaces: true } });
    const res = await putAccess(client, { ...HOME_ONLY, space_ids: [spaceC] });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await chosenOf(client)).toEqual([spaceC]);
    expect(await clientRow(client)).toMatchObject({ allTeamSpaces: false });
  });

  it("is idempotent: the identical body records nothing", async () => {
    const client = await seedClient("app", { access: { spaceIds: [spaceB] } });
    const res = await putAccess(client, { ...HOME_ONLY, space_ids: [spaceB] });
    expect(res.status).toBe(200);
    const events = await db
      .select()
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.orgId, ctx.orgId),
          eq(auditEvents.action, "integration.oauth_client.access_changed"),
        ),
      );
    expect(events).toEqual([]);
  });

  it("answers 404 for a client of another integration or an unknown id", async () => {
    expect((await putAccess(crypto.randomUUID(), HOME_ONLY)).status).toBe(404);
  });
});

describe("PUT /oauth-clients/{id}/access: who may move it", () => {
  /** A member holding `integrations:configure` in the listed spaces only. */
  async function configurerOf(...spaceIds: string[]): Promise<TestContext> {
    const member = await memberContext(ctx, "member");
    for (const spaceId of spaceIds) {
      await seedSpaceGrant({
        orgId: ctx.orgId,
        spaceId,
        userId: member.user.id,
        permissions: ["integrations:read", "integrations:configure", "integrations:connect"],
      });
    }
    return member;
  }

  it("refuses an org axis without org-integrations:configure (403), and honours it with the permission", async () => {
    const client = await seedClient("app");
    const admin = await configurerOf(ctx.defaultSpaceId);
    for (const body of [
      { ...HOME_ONLY, all_personal_spaces: true },
      { ...HOME_ONLY, all_team_spaces: true },
      WHOLE_ORG,
    ]) {
      const refused = await putAccess(client, body, asSpace(ctx.defaultSpaceId, admin));
      expect([JSON.stringify(body), refused.status]).toEqual([JSON.stringify(body), 403]);
    }
    expect(await clientRow(client)).toMatchObject({
      allPersonalSpaces: false,
      allTeamSpaces: false,
    });

    const res = await putAccess(client, WHOLE_ORG);
    expect(res.status).toBe(200);
    expect(await clientRow(client)).toMatchObject({ allPersonalSpaces: true, allTeamSpaces: true });
  });

  it("refuses narrowing a client that has an org axis without org-integrations:configure (403)", async () => {
    const client = await seedClient("app", { access: WHOLE_ORG_ACCESS });
    const admin = await configurerOf(ctx.defaultSpaceId);
    const refused = await putAccess(client, HOME_ONLY, asSpace(ctx.defaultSpaceId, admin));
    expect(refused.status).toBe(403);
    expect(await clientRow(client)).toMatchObject({ allPersonalSpaces: true, allTeamSpaces: true });
  });

  it("judges the whole diff: a space added through space_ids needs no permission there, and any change needs the integration's home", async () => {
    const client = await seedClient("app", { access: { spaceIds: [spaceC] } });
    const homeOnly = await configurerOf(ctx.defaultSpaceId);
    const ok = await putAccess(
      client,
      { ...HOME_ONLY, space_ids: [spaceB, spaceC] },
      asSpace(ctx.defaultSpaceId, homeOnly),
    );
    expect(ok.status, await ok.clone().text()).toBe(200);
    expect(await chosenOf(client)).toEqual([spaceB, spaceC].sort());

    // A governor of a chosen space alone cannot take it out: the home's governor manages the access.
    const ofB = await configurerOf(spaceB);
    expect(
      (await putAccess(client, { ...HOME_ONLY, space_ids: [spaceC] }, asSpace(spaceB, ofB))).status,
    ).toBe(403);
    expect(await chosenOf(client)).toEqual([spaceB, spaceC].sort());
  });

  it("is the integration home's governor's from any request space, and refused to a caller configuring only the request space", async () => {
    await homeIntegrationIn(spaceB);
    const client = await seedClient("app");
    const toC = { ...HOME_ONLY, space_ids: [spaceC] };
    // Configures the request space A, not the integration's home B.
    const ofA = await configurerOf(ctx.defaultSpaceId);
    expect((await putAccess(client, toC, asSpace(ctx.defaultSpaceId, ofA))).status).toBe(403);
    expect(await chosenOf(client)).toEqual([]);
    // Configures B, asks from A.
    const ofB = await configurerOf(spaceB);
    await seedSpaceGrant({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ofB.user.id,
      permissions: ["integrations:read"],
    });
    const res = await putAccess(client, toC, asSpace(ctx.defaultSpaceId, ofB));
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await chosenOf(client)).toEqual([spaceC]);
  });

  it("keeps a chosen space the caller cannot see", async () => {
    const hidden = (await seedSpace({ orgId: ctx.orgId, name: "Hidden", visibility: "private" }))
      .id;
    await seedSpacePackage(hidden, INTEGRATION);
    const client = await seedClient("app", { access: { spaceIds: [spaceB, hidden] } });
    const member = await memberContext(ctx, "member");
    for (const spaceId of [ctx.defaultSpaceId, spaceB]) {
      await seedSpaceGrant({
        orgId: ctx.orgId,
        spaceId,
        userId: member.user.id,
        permissions: ["integrations:read", "integrations:configure", "integrations:connect"],
      });
    }
    const res = await putAccess(
      client,
      { ...HOME_ONLY, space_ids: [] },
      asSpace(ctx.defaultSpaceId, member),
    );
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await chosenOf(client)).toEqual([hidden]);
  });

  it("refuses a caller who does not configure the home (403)", async () => {
    const client = await seedClient("app");
    const reader = await memberContext(ctx, "member", "viewer");
    const res = await putAccess(client, HOME_ONLY, asSpace(ctx.defaultSpaceId, reader));
    expect(res.status).toBe(403);
  });

  it("refuses a credential pinned to the home a team space outside its pin (404: it does not see it)", async () => {
    const client = await seedClient("app");
    const key = await seedApiKey({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      scopes: ["integrations:read", "integrations:configure"],
    });
    const res = await putAccess(
      client,
      { ...HOME_ONLY, space_ids: [spaceB] },
      { Authorization: `Bearer ${key.rawKey}`, "Content-Type": "application/json" },
    );
    expect(res.status, await res.clone().text()).toBe(404);
    expect(await chosenOf(client)).toEqual([]);
  });

  it("lets the home's governor add a team space it sees without any permission there", async () => {
    const client = await seedClient("app");
    const member = await memberContext(ctx, "member");
    await seedSpaceGrant({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: member.user.id,
      permissions: ["integrations:read", "integrations:configure"],
    });
    await seedSpaceGrant({
      orgId: ctx.orgId,
      spaceId: spaceB,
      userId: member.user.id,
      permissions: ["integrations:read"],
    });
    const res = await putAccess(
      client,
      { ...HOME_ONLY, space_ids: [spaceB] },
      asSpace(ctx.defaultSpaceId, member),
    );
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await chosenOf(client)).toEqual([spaceB]);
  });
});

describe("PUT /oauth-clients/{id}/access: narrowing", () => {
  it("answers 200, disables every schedule naming a minted connection in the space left (the owner's too), drops it from the owner's pins there and audits it", async () => {
    const client = await seedClient("app", { access: { spaceIds: [spaceB, spaceC] } });
    const minted = await seedConnection({ clientRef: client, sharedSpaceIds: [spaceB, spaceC] });
    const member = await memberContext(ctx, "member");
    const AGENT = "@myorg/agent-b";
    await seedAgent({ id: AGENT, orgId: ctx.orgId, homeSpaceId: spaceB });
    await seedAgent({ id: "@myorg/agent-c", orgId: ctx.orgId, homeSpaceId: spaceC });
    const foreign = await seedSchedule({
      packageId: AGENT,
      orgId: ctx.orgId,
      spaceId: spaceB,
      userId: member.user.id,
      connectionOverrides: { [INTEGRATION]: [minted] },
    });
    const owners = await seedSchedule({
      packageId: AGENT,
      orgId: ctx.orgId,
      spaceId: spaceB,
      userId: ctx.user.id,
      connectionOverrides: { [INTEGRATION]: [minted] },
    });
    // The space C still reached: untouched.
    const inC = await seedSchedule({
      packageId: "@myorg/agent-c",
      orgId: ctx.orgId,
      spaceId: spaceC,
      userId: ctx.user.id,
      connectionOverrides: { [INTEGRATION]: [minted] },
    });
    await db.insert(integrationPins).values([
      {
        spaceId: spaceB,
        packageId: AGENT,
        integrationId: INTEGRATION,
        userId: ctx.user.id,
        connectionIds: [minted],
      },
      {
        spaceId: spaceC,
        packageId: "@myorg/agent-c",
        integrationId: INTEGRATION,
        userId: ctx.user.id,
        connectionIds: [minted],
      },
    ]);
    expect(await listIn(spaceB)).toEqual([minted]);

    const res = await putAccess(client, { ...HOME_ONLY, space_ids: [spaceC] });
    expect(res.status, await res.clone().text()).toBe(200);

    const enabled = new Map(
      (await db.select({ id: schedules.id, enabled: schedules.enabled }).from(schedules)).map(
        (row) => [row.id, row.enabled],
      ),
    );
    expect(enabled.get(foreign.id)).toBe(false);
    expect(enabled.get(owners.id)).toBe(false);
    expect(enabled.get(inC.id)).toBe(true);
    const pins = await db
      .select({ spaceId: integrationPins.spaceId, connectionIds: integrationPins.connectionIds })
      .from(integrationPins);
    expect(pins).toEqual([{ spaceId: spaceC, connectionIds: [minted] }]);
    expect(await listIn(spaceB)).toEqual([]);
    expect(await listIn(spaceC)).toEqual([minted]);

    const audits = await db
      .select()
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.orgId, ctx.orgId),
          eq(auditEvents.action, "integration.oauth_client.access_changed"),
        ),
      );
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      spaceId: ctx.defaultSpaceId,
      resourceId: `${INTEGRATION}#google#${client}`,
      before: { allTeamSpaces: false, spaceIds: [spaceB, spaceC].sort() },
      after: {
        allTeamSpaces: false,
        spaceIds: [spaceC],
        leftSpaceIds: [spaceB],
        disabledScheduleIds: [foreign.id, owners.id].sort(),
      },
    });
  });

  it("records one event in the home and one in the space concerned, nothing for a no-op", async () => {
    const client = await seedClient("app");
    const toB = { ...HOME_ONLY, space_ids: [spaceB] };
    expect((await putAccess(client, toB)).status).toBe(200);
    expect((await putAccess(client, HOME_ONLY)).status).toBe(200);
    expect((await putAccess(client, HOME_ONLY)).status).toBe(200);
    const events = await db.select().from(auditEvents).where(eq(auditEvents.orgId, ctx.orgId));
    const where = (action: string) =>
      events.filter((e) => e.action === action).map((e) => e.spaceId);
    expect(where("integration.oauth_client.access_changed")).toEqual([
      ctx.defaultSpaceId,
      ctx.defaultSpaceId,
    ]);
    expect(where("integration.oauth_client.space_entered")).toEqual([spaceB]);
    expect(where("integration.oauth_client.space_left")).toEqual([spaceB]);
  });

  it("refuses (409 connection_pinned) while an admin pin names a connection it minted in a space it leaves", async () => {
    const client = await seedClient("app", { access: { spaceIds: [spaceB] } });
    const minted = await seedConnection({ clientRef: client, sharedSpaceIds: [spaceB] });
    const AGENT = "@myorg/agent-b";
    await seedAgent({ id: AGENT, orgId: ctx.orgId, homeSpaceId: spaceB });
    await db.insert(integrationPins).values({
      spaceId: spaceB,
      packageId: AGENT,
      integrationId: INTEGRATION,
      connectionIds: [minted],
      allowAdditionalConnections: false,
    });
    const res = await putAccess(client, HOME_ONLY);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe("connection_pinned");
    expect(await chosenOf(client)).toEqual([spaceB]);
    expect(await sharesOf(minted)).toEqual([spaceB]);
  });

  it("refuses narrowing the org default while another client reaches every space (409 default_client_in_use)", async () => {
    const orgDefault = await seedClient("default", { access: WHOLE_ORG_ACCESS, isDefault: true });
    const other = await seedClient("other", { access: WHOLE_ORG_ACCESS });
    const res = await putAccess(orgDefault, HOME_ONLY);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe("default_client_in_use");

    // Once the other is the default, the former default narrows freely.
    const set = await app.request(
      `/api/org-integrations/${INTEGRATION}/auths/google/default-client`,
      {
        method: "PUT",
        headers: { ...orgOnlyHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({ client_ref: other }),
      },
    );
    expect(set.status).toBe(200);
    expect((await putAccess(orgDefault, HOME_ONLY)).status).toBe(200);
    expect(await clientRow(orgDefault)).toMatchObject({ isDefault: false, allTeamSpaces: false });
  });

  it("narrowing the only full-reach client drops its org default flag", async () => {
    const orgDefault = await seedClient("default", { access: WHOLE_ORG_ACCESS, isDefault: true });
    const res = await putAccess(orgDefault, HOME_ONLY);
    expect(res.status).toBe(200);
    expect(await clientRow(orgDefault)).toMatchObject({
      isDefault: false,
      allPersonalSpaces: false,
      allTeamSpaces: false,
    });
    const orgList = await app.request(`/api/org-integrations/${INTEGRATION}/auths/google/clients`, {
      headers: orgOnlyHeaders(ctx),
    });
    expect(((await orgList.json()) as ClientList).org_default_ref).toBeNull();
  });
});

describe("a member's connection serves only where its minting client reaches", () => {
  it("is listed in its integration's home and not in another space, and served there once the access adds it", async () => {
    const client = await seedClient("home-only");
    const connection = await seedConnection({ clientRef: client });
    expect(await listIn(ctx.defaultSpaceId)).toEqual([connection]);
    expect(await listIn(spaceB)).toEqual([]);
    expect(await listIn(spaceC)).toEqual([]);

    expect((await putAccess(client, { ...HOME_ONLY, space_ids: [spaceB] })).status).toBe(200);
    expect(await listIn(spaceB)).toEqual([connection]);
    expect(await listIn(spaceC)).toEqual([]);

    // And not served again once narrowed back.
    expect((await putAccess(client, HOME_ONLY)).status).toBe(200);
    expect(await listIn(spaceB)).toEqual([]);
    expect(await listIn(ctx.defaultSpaceId)).toEqual([connection]);
  });

  it("is served everywhere by a client reaching every space", async () => {
    const client = await seedClient("whole", { access: WHOLE_ORG_ACCESS });
    const connection = await seedConnection({ clientRef: client });
    for (const spaceId of [ctx.defaultSpaceId, spaceB, spaceC]) {
      expect([spaceId, await listIn(spaceId)]).toEqual([spaceId, [connection]]);
    }
  });

  it("refuses sharing it into a space its client does not reach (409 client_reach_too_narrow), and shares into one it reaches", async () => {
    const client = await seedClient("home-only", { access: { spaceIds: [spaceC] } });
    const connection = await seedConnection({ clientRef: client });
    const share = (spaceId: string) =>
      app.request(`${BASE}/connections/${connection}/shares/${spaceId}`, {
        method: "PUT",
        headers: asSpace(ctx.defaultSpaceId),
      });

    const refused = await share(spaceB);
    expect(refused.status).toBe(409);
    const body = (await refused.json()) as { code: string; space_ids: string[] };
    expect(body.code).toBe("client_reach_too_narrow");
    expect(body.space_ids).toEqual([spaceB]);
    expect(await sharesOf(connection)).toEqual([]);

    expect((await share(spaceC)).status).toBe(204);
    expect(await sharesOf(connection)).toEqual([spaceC]);
  });

  it("refuses a reconnect through a client_ref not reaching every space the connection is used in (409 client_reach_too_narrow)", async () => {
    const wide = await seedClient("wide", { access: WHOLE_ORG_ACCESS, isDefault: true });
    const narrow = await seedClient("narrow");
    const connection = await seedConnection({ clientRef: wide, sharedSpaceIds: [spaceB] });
    const reconnect = (clientRef: string) =>
      app.request(`${BASE}/auths/google/connect/oauth2`, {
        method: "POST",
        headers: asSpace(ctx.defaultSpaceId),
        body: JSON.stringify({ connection_id: connection, client_ref: clientRef }),
      });

    const refused = await reconnect(narrow);
    expect(refused.status).toBe(409);
    const body = (await refused.json()) as { code: string; space_ids: string[] };
    expect(body.code).toBe("client_reach_too_narrow");
    expect(body.space_ids).toEqual([spaceB]);
    expect((await reconnect(wide)).status).toBe(200);
  });
  it("counts the spaces where the owner's own schedules or pins name the connection as spaces it is used in, not one it stopped serving", async () => {
    const wide = await seedClient("wide", { access: WHOLE_ORG_ACCESS, isDefault: true });
    const narrow = await seedClient("narrow");
    const AGENT = "@myorg/agent-b";
    await seedAgent({ id: AGENT, orgId: ctx.orgId, homeSpaceId: spaceB });
    await seedAgent({ id: "@myorg/agent-c", orgId: ctx.orgId, homeSpaceId: spaceC });
    const bySchedule = await seedConnection({ clientRef: wide });
    await seedSchedule({
      packageId: AGENT,
      orgId: ctx.orgId,
      spaceId: spaceB,
      userId: ctx.user.id,
      connectionOverrides: { [INTEGRATION]: [bySchedule] },
    });
    const byPin = await seedConnection({ clientRef: wide, label: "Connexion 2" });
    await db.insert(integrationPins).values({
      spaceId: spaceC,
      packageId: "@myorg/agent-c",
      integrationId: INTEGRATION,
      userId: ctx.user.id,
      connectionIds: [byPin],
    });
    for (const [connection, spaceId] of [
      [bySchedule, spaceB],
      [byPin, spaceC],
    ] as const) {
      const refused = await app.request(`${BASE}/auths/google/connect/oauth2`, {
        method: "POST",
        headers: asSpace(ctx.defaultSpaceId),
        body: JSON.stringify({ connection_id: connection, client_ref: narrow }),
      });
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({
        code: "client_reach_too_narrow",
        space_ids: [spaceId],
      });
    }

    // Narrowed out of B, `wide` stops the connection serving B: the owner's schedule there no
    // longer counts, so the home-only client may renew it.
    const narrowed = await putAccess(wide, { ...HOME_ONLY, space_ids: [spaceC] });
    expect(narrowed.status, await narrowed.clone().text()).toBe(200);
    const renewed = await app.request(`${BASE}/auths/google/connect/oauth2`, {
      method: "POST",
      headers: asSpace(ctx.defaultSpaceId),
      body: JSON.stringify({ connection_id: bySchedule, client_ref: narrow }),
    });
    expect(renewed.status, await renewed.clone().text()).toBe(200);
  });
});

describe("deleting a space", () => {
  const deleteSpace = (spaceId: string) =>
    app.request(`/api/spaces/${spaceId}`, { method: "DELETE", headers: orgOnlyHeaders(ctx) });

  it("deletes a team space only chosen by a client: the client stays, its other reach unchanged", async () => {
    const client = await seedClient("app", {
      access: { allPersonalSpaces: true, spaceIds: [spaceB, spaceC] },
    });
    const connection = await seedConnection({ clientRef: client, sharedSpaceIds: [spaceC] });

    const res = await deleteSpace(spaceB);
    expect(res.status, await res.clone().text()).toBeLessThan(300);
    expect(await db.select().from(spaces).where(eq(spaces.id, spaceB))).toEqual([]);

    expect(await clientRow(client)).toMatchObject({
      allPersonalSpaces: true,
      allTeamSpaces: false,
    });
    expect(await chosenOf(client)).toEqual([spaceC]);
    expect(await listIn(ctx.defaultSpaceId)).toEqual([connection]);
    expect(await listIn(spaceC)).toEqual([connection]);
    const clientAudits = (await db.select({ action: auditEvents.action }).from(auditEvents)).filter(
      (event) => event.action.startsWith("integration.oauth_client."),
    );
    expect(clientAudits).toEqual([]);
  });

  it("refuses deleting the integration's home (409 space_homes_packages) and touches no client", async () => {
    await homeIntegrationIn(spaceB);
    const client = await seedClient("app", { access: { spaceIds: [spaceC] } });
    const res = await deleteSpace(spaceB);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe("space_homes_packages");
    expect(await clientRow(client)).toBeDefined();
    expect(await chosenOf(client)).toEqual([spaceC]);
  });
});

describe("the client lists", () => {
  it("the space list holds only the clients reaching the space, with the actions of each caller", async () => {
    await homeIntegrationIn(spaceB);
    const homeOnly = await seedClient("home-only");
    const chosenA = await seedClient("chosen-a", { access: { spaceIds: [ctx.defaultSpaceId] } });
    const whole = await seedClient("whole", { access: WHOLE_ORG_ACCESS });
    const connection = await seedConnection({ clientRef: chosenA });
    expect(connection).toBeDefined();

    const list = async (who: TestContext, spaceId: string) => {
      const res = await app.request(CLIENTS, { headers: asSpace(spaceId, who) });
      expect(res.status).toBe(200);
      return (await res.json()) as ClientList;
    };

    const asOwner = await list(ctx, ctx.defaultSpaceId);
    const refs = asOwner.data.map((c) => c.client_ref).sort();
    expect(refs).toEqual([chosenA, whole].sort());
    expect(refs).not.toContain(homeOnly);
    const byRef = new Map(asOwner.data.map((c) => [c.client_ref, c]));
    expect(byRef.get(chosenA)).toMatchObject({
      access: {
        all_personal_spaces: false,
        all_team_spaces: false,
        space_ids: [ctx.defaultSpaceId],
      },
      connection_count: 1,
      allowed_actions: ALL_ACTIONS,
    });
    expect(byRef.get(chosenA)).not.toHaveProperty("home_space_id");
    expect(byRef.get(whole)).toMatchObject({ access: WHOLE_ORG, allowed_actions: ALL_ACTIONS });

    const grant = async (who: TestContext, spaceId: string, permissions: string[]) =>
      seedSpaceGrant({ orgId: ctx.orgId, spaceId, userId: who.user.id, permissions });
    const CONFIGURE = ["integrations:read", "integrations:configure", "integrations:connect"];
    // A space admin of the request space A: governs no client of an integration homed in B.
    const adminOfA = await memberContext(ctx, "member");
    await grant(adminOfA, ctx.defaultSpaceId, CONFIGURE);
    const actionsOfA = new Map(
      (await list(adminOfA, ctx.defaultSpaceId)).data.map((c) => [c.client_ref, c.allowed_actions]),
    );
    expect(actionsOfA.get(chosenA)).toEqual([]);
    expect(actionsOfA.get(whole)).toEqual([]);
    // A space admin of the home B, listing from A: governs its clients, not an org axis.
    const adminOfB = await memberContext(ctx, "member");
    await grant(adminOfB, ctx.defaultSpaceId, ["integrations:read"]);
    await grant(adminOfB, spaceB, CONFIGURE);
    const actionsOfB = new Map(
      (await list(adminOfB, ctx.defaultSpaceId)).data.map((c) => [c.client_ref, c.allowed_actions]),
    );
    expect(actionsOfB.get(chosenA)).toEqual(ALL_ACTIONS);
    expect(actionsOfB.get(whole)).toEqual([]);
    const edit = (who: TestContext) =>
      app.request(`${BASE}/oauth-clients/${chosenA}`, {
        method: "PATCH",
        headers: asSpace(ctx.defaultSpaceId, who),
        body: JSON.stringify({ redirect_uri: "https://example.com/cb" }),
      });
    expect((await edit(adminOfA)).status).toBe(403);
    const edited = await edit(adminOfB);
    expect(edited.status, await edited.clone().text()).toBe(200);

    // The home lists every client of the integration.
    const inB = await list(ctx, spaceB);
    expect(inB.data.map((c) => c.client_ref).sort()).toEqual([homeOnly, chosenA, whole].sort());
  });

  it("the org list holds every client with the spaces that chose it, and its default refuses a client not reaching every space", async () => {
    const homeOnly = await seedClient("home-only");
    const homeOnlyB = await seedClient("chosen-b", { access: { spaceIds: [spaceB] } });
    const whole = await seedClient("whole", { access: WHOLE_ORG_ACCESS, isDefault: true });
    const orgList = async () => {
      const res = await app.request(`/api/org-integrations/${INTEGRATION}/auths/google/clients`, {
        headers: orgOnlyHeaders(ctx),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as ClientList;
    };

    const list = await orgList();
    expect(list.data.map((c) => c.client_ref).sort()).toEqual([homeOnly, homeOnlyB, whole].sort());
    expect(list.org_default_ref).toBe(whole);
    for (const c of list.data) expect(Array.isArray(c.default_in_space_ids)).toBe(true);

    const setDefault = (clientRef: string) =>
      app.request(`/api/org-integrations/${INTEGRATION}/auths/google/default-client`, {
        method: "PUT",
        headers: { ...orgOnlyHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({ client_ref: clientRef }),
      });
    for (const narrow of [homeOnly, homeOnlyB]) {
      const res = await setDefault(narrow);
      expect([narrow, res.status]).toEqual([narrow, 400]);
    }
    expect((await orgList()).org_default_ref).toBe(whole);
  });
});

describe("the client list's server verdicts", () => {
  it("connection_id keeps the clients a reconnect may go through: reaching here and every space the connection is used in", async () => {
    const homeOnly = await seedClient("home-only");
    const withB = await seedClient("with-b", { access: { spaceIds: [spaceB] } });
    const whole = await seedClient("whole", { access: WHOLE_ORG_ACCESS, isDefault: true });
    // The space's own choice is a client the filter excludes; what it resolves to without one is not.
    await seedSpaceClientChoice(ctx.defaultSpaceId, INTEGRATION, "google", homeOnly);
    // Minted through `withB`, shared into B: B is a space a renewal's client must reach.
    const connection = await seedConnection({ clientRef: withB, sharedSpaceIds: [spaceB] });
    const list = async (query: string, who: TestContext = ctx) =>
      app.request(`${CLIENTS}${query}`, { headers: asSpace(ctx.defaultSpaceId, who) });

    const all = (await (await list("")).json()) as ClientList;
    expect(all.data.map((c) => c.client_ref).sort()).toEqual([homeOnly, withB, whole].sort());
    const res = await list(`?connection_id=${connection}`);
    expect(res.status).toBe(200);
    const filtered = (await res.json()) as ClientList;
    expect(filtered.data.map((c) => c.client_ref).sort()).toEqual([withB, whole].sort());
    expect(all.default).toEqual({ client_ref: homeOnly, inherited: false });
    expect(filtered.default).toBeNull();
    expect(filtered.automatic).toEqual({ client_ref: whole });

    // Another member's connection, an unknown one and a malformed id: none to reconnect here.
    const member = await memberContext(ctx, "member");
    await seedSpaceGrant({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: member.user.id,
      permissions: ["integrations:read", "integrations:configure", "integrations:connect"],
    });
    expect((await list(`?connection_id=${connection}`, member)).status).toBe(404);
    expect((await list(`?connection_id=${crypto.randomUUID()}`)).status).toBe(404);
    expect((await list("?connection_id=nope")).status).toBe(404);
    // The organization list has no reconnect to filter for.
    const orgRes = await app.request(
      `/api/org-integrations/${INTEGRATION}/auths/google/clients?connection_id=${connection}`,
      { headers: orgOnlyHeaders(ctx) },
    );
    expect(orgRes.status).toBe(400);
  });

  it("the org default another client could replace is held: default_in_use, no delete offered, and both refused", async () => {
    const orgDefault = await seedClient("default", { access: WHOLE_ORG_ACCESS, isDefault: true });
    const listed = async () =>
      new Map(
        (
          (await (
            await app.request(CLIENTS, { headers: asSpace(ctx.defaultSpaceId) })
          ).json()) as ClientList
        ).data.map((c) => [c.client_ref, c]),
      );
    // Alone, it can go.
    expect((await listed()).get(orgDefault)).toMatchObject({
      default_in_use: false,
      allowed_actions: ALL_ACTIONS,
    });
    const sibling = await seedClient("sibling", { access: WHOLE_ORG_ACCESS });
    const held = await listed();
    expect(held.get(orgDefault)).toMatchObject({
      default_in_use: true,
      allowed_actions: ["edit", "manage_access"],
    });
    expect(held.get(sibling)).toMatchObject({
      default_in_use: false,
      allowed_actions: ALL_ACTIONS,
    });
    const remove = await app.request(`${BASE}/oauth-clients/${orgDefault}`, {
      method: "DELETE",
      headers: asSpace(ctx.defaultSpaceId),
    });
    expect(remove.status).toBe(409);
    expect((await putAccess(orgDefault, HOME_ONLY)).status).toBe(409);
  });

  it("an adoption of a platform client the deployment no longer provides does not hold the org default", async () => {
    const orgDefault = await seedClient("default", { access: WHOLE_ORG_ACCESS, isDefault: true });
    await seedOAuthClient({
      orgId: ctx.orgId,
      integrationId: INTEGRATION,
      authKey: "google",
      systemClientRef: "withdrawn-platform-client",
      access: WHOLE_ORG_ACCESS,
    });
    const res = await app.request(CLIENTS, { headers: asSpace(ctx.defaultSpaceId) });
    const listed = ((await res.json()) as ClientList).data.find((c) => c.client_ref === orgDefault);
    expect(listed).toMatchObject({ default_in_use: false, allowed_actions: ALL_ACTIONS });
  });
});

describe("a client's space_ids names only the spaces the caller can see", () => {
  it("an org admin sees every chosen space; a member sees the ones it is in and not a private one", async () => {
    const hidden = (await seedSpace({ orgId: ctx.orgId, name: "Hidden", visibility: "private" }))
      .id;
    const client = await seedClient("app", { access: { spaceIds: [spaceB, hidden] } });
    const member = await memberContext(ctx, "member");
    for (const spaceId of [ctx.defaultSpaceId, spaceB]) {
      await seedSpaceGrant({
        orgId: ctx.orgId,
        spaceId,
        userId: member.user.id,
        permissions: ["integrations:read", "integrations:configure", "integrations:connect"],
      });
    }
    const spaceIdsOf = async (who: TestContext) => {
      const res = await app.request(CLIENTS, { headers: asSpace(ctx.defaultSpaceId, who) });
      expect(res.status).toBe(200);
      return ((await res.json()) as ClientList).data.find((c) => c.client_ref === client)!.access
        .space_ids;
    };
    expect(await spaceIdsOf(ctx)).toEqual([spaceB, hidden].sort());
    expect(await spaceIdsOf(member)).toEqual([spaceB]);
    // The org list filters the same way.
    const orgList = await app.request(`/api/org-integrations/${INTEGRATION}/auths/google/clients`, {
      headers: orgOnlyHeaders(ctx),
    });
    expect(
      ((await orgList.json()) as ClientList).data.find((c) => c.client_ref === client)!.access
        .space_ids,
    ).toEqual([spaceB, hidden].sort());
  });
});

describe("a credential confined to spaces never holds the organization axis", () => {
  const KEY_SCOPES = ["integrations:read", "integrations:configure", "org-integrations:configure"];
  const keyHeaders = async (spaceId: string) => {
    const key = await seedApiKey({
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      scopes: KEY_SCOPES,
      spaceId,
    });
    return {
      Authorization: `Bearer ${key.rawKey}`,
      "X-Org-Id": ctx.orgId,
      "Content-Type": "application/json",
    };
  };

  it("refuses an org axis on an access change", async () => {
    const client = await seedClient("app");
    const confined = await keyHeaders(ctx.defaultSpaceId);
    for (const body of [
      { ...HOME_ONLY, all_personal_spaces: true },
      { ...HOME_ONLY, all_team_spaces: true },
    ]) {
      const res = await putAccess(client, body, confined);
      expect([JSON.stringify(body), res.status]).toEqual([JSON.stringify(body), 403]);
    }
    expect(await clientRow(client)).toMatchObject({
      allPersonalSpaces: false,
      allTeamSpaces: false,
    });
  });

  it("refuses creating a client with an org axis, and creates one reaching its home only", async () => {
    const confined = await keyHeaders(ctx.defaultSpaceId);
    const create = (access?: Access) =>
      app.request(`${CLIENTS.replace("/clients", "/oauth-clients")}`, {
        method: "POST",
        headers: confined,
        body: JSON.stringify({
          client_id: `cid-${crypto.randomUUID()}`,
          client_secret: "shh",
          ...(access ? { access } : {}),
        }),
      });
    const refused = await create(WHOLE_ORG);
    expect(refused.status).toBe(403);
    expect(await db.select().from(integrationOauthClients)).toEqual([]);
    const ok = await create();
    expect(ok.status, await ok.clone().text()).toBe(201);
  });
});

describe("creating a client with an organization axis, whatever the credential", () => {
  const ADMIN = ["integrations:read", "integrations:configure", "org-integrations:configure"];
  const CREDENTIALS: Record<
    string,
    { headers: () => Promise<Record<string, string>>; status: number }
  > = {
    "the chat's loopback bearer of an administrator, bound to a space": {
      headers: async () =>
        loopbackHeaders(ctx, ctx.orgId, {
          orgRole: "owner",
          permissions: ADMIN,
          spaceIds: [ctx.defaultSpaceId],
        }),
      status: 403,
    },
    "the chat's loopback bearer of an administrator, unbound": {
      headers: async () =>
        loopbackHeaders(ctx, ctx.orgId, { orgRole: "owner", permissions: ADMIN }),
      status: 201,
    },
    "an MCP instance token of a space administrator": {
      headers: async () =>
        mcpInstanceDispatchHeaders(app, await memberContext(ctx, "member", "admin")),
      status: 403,
    },
    "an MCP instance token of an organization administrator": {
      headers: async () => mcpInstanceDispatchHeaders(app, ctx),
      status: 201,
    },
  };

  for (const [credential, { headers, status }] of Object.entries(CREDENTIALS)) {
    it(`answers ${status} to ${credential}`, async () => {
      const res = await app.request(`${BASE}/auths/google/oauth-clients`, {
        method: "POST",
        headers: {
          ...(await headers()),
          "X-Space-Id": ctx.defaultSpaceId,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          client_id: `cid-${crypto.randomUUID()}`,
          client_secret: "shh",
          access: WHOLE_ORG,
        }),
      });
      expect(res.status, await res.clone().text()).toBe(status);
      expect(await db.select().from(integrationOauthClients)).toHaveLength(status === 201 ? 1 : 0);
    });
  }
});

describe("converting a personal space to a team space", () => {
  it("withdraws a client that reached it only through all_personal_spaces: the space's choice of it goes, and the admin pin and org default there drop what it minted instead of refusing", async () => {
    const owner = await memberContext(ctx, "member");
    const personal = await seedSpace({
      orgId: ctx.orgId,
      name: "Orphaned",
      ownerUserId: owner.user.id,
      orphanedAt: new Date(),
      visibility: "private",
    });
    await seedSpacePackage(personal.id, INTEGRATION);
    const agent = "@myorg/agent";
    await seedPackage({ id: agent, orgId: ctx.orgId, type: "agent", homeSpaceId: personal.id });
    const client = await seedClient("app", { access: { allPersonalSpaces: true } });
    const staying = await seedClient("whole", { access: WHOLE_ORG_ACCESS });
    const leaving = await seedConnection({
      clientRef: client,
      userId: owner.user.id,
      originSpaceId: personal.id,
    });
    const kept = await seedConnection({
      clientRef: staying,
      userId: owner.user.id,
      originSpaceId: personal.id,
      label: "Connexion 2",
    });
    await db.insert(integrationPins).values({
      spaceId: personal.id,
      packageId: agent,
      integrationId: INTEGRATION,
      userId: null,
      connectionIds: [leaving, kept],
    });
    await db.insert(integrationOrgDefaults).values({
      spaceId: personal.id,
      integrationId: INTEGRATION,
      connectionIds: [leaving],
    });
    await seedSpaceClientChoice(personal.id, INTEGRATION, "google", client);
    // A second withdrawn client, chosen in the same row for another auth.
    const otherAuth = await seedOAuthClient({
      orgId: ctx.orgId,
      integrationId: INTEGRATION,
      authKey: "other",
      clientId: "other-app",
      access: { allPersonalSpaces: true },
    });
    await seedSpaceClientChoice(personal.id, INTEGRATION, "other", otherAuth);

    const res = await app.request(`/api/spaces/${personal.id}/convert-to-team`, {
      method: "POST",
      headers: authHeaders(ctx),
    });
    expect(res.status, await res.clone().text()).toBe(200);

    expect(
      await db
        .select({ connectionIds: integrationPins.connectionIds })
        .from(integrationPins)
        .where(eq(integrationPins.spaceId, personal.id)),
    ).toEqual([{ connectionIds: [kept] }]);
    const trail = await db
      .select({
        action: auditEvents.action,
        spaceId: auditEvents.spaceId,
        resourceId: auditEvents.resourceId,
        before: auditEvents.before,
        after: auditEvents.after,
      })
      .from(auditEvents)
      .where(eq(auditEvents.orgId, ctx.orgId));
    const of = (action: string) => trail.filter((event) => event.action === action);
    const withdrawn = [`${INTEGRATION}#google#${client}`, `${INTEGRATION}#other#${otherAuth}`];
    const byResource = (events: typeof trail) =>
      events.toSorted((a, b) => a.resourceId!.localeCompare(b.resourceId!));
    expect(byResource(of("integration.oauth_client.space_left"))).toEqual(
      withdrawn
        .toSorted()
        .map((resourceId) => expect.objectContaining({ spaceId: personal.id, resourceId })),
    );
    expect(byResource(of("integration.oauth_client.access_changed"))).toEqual(
      withdrawn.toSorted().map((resourceId) =>
        expect.objectContaining({
          spaceId: ctx.defaultSpaceId,
          resourceId,
          after: expect.objectContaining({
            reason: "space_converted",
            leftSpaceIds: [personal.id],
          }),
        }),
      ),
    );
    expect(of("integration.pin.upserted")).toEqual([
      expect.objectContaining({
        spaceId: personal.id,
        resourceId: `${INTEGRATION}#${agent}`,
        before: { connectionIds: [leaving, kept] },
        after: { connectionIds: [kept], reason: "space_converted" },
      }),
    ]);
    expect(of("integration.org_default.deleted")).toEqual([
      expect.objectContaining({
        spaceId: personal.id,
        resourceId: INTEGRATION,
        before: { connectionIds: [leaving] },
        after: { reason: "space_converted" },
      }),
    ]);
    expect(
      await db
        .select()
        .from(integrationOrgDefaults)
        .where(eq(integrationOrgDefaults.spaceId, personal.id)),
    ).toEqual([]);
    expect(await spaceClientChoice(personal.id, INTEGRATION, "google")).toBeUndefined();
    expect(await spaceClientChoice(personal.id, INTEGRATION, "other")).toBeUndefined();
    expect(await clientRow(client)).toMatchObject({ allPersonalSpaces: true });
  });
});

describe("a client the caller cannot see", () => {
  it("answers 404 to its edit, its access and its delete; a visible client the caller does not govern is 403; an organization administrator gets 404 too on a member's personal one", async () => {
    // Homed in a stranger's personal space: a client reaching only that home is hidden.
    await homeIntegrationIn(await seedUnreachableSpace(ctx.orgId));
    const hidden = await seedClient("hidden");
    const visible = await seedClient("visible", { access: { spaceIds: [ctx.defaultSpaceId] } });
    const reader = await memberContext(ctx, "member", "viewer");
    const spaceAdmin = await memberContext(ctx, "member", "admin");
    const writes = (clientId: string, headers: Record<string, string>) => [
      () =>
        app.request(`${BASE}/oauth-clients/${clientId}`, {
          method: "PATCH",
          headers,
          body: JSON.stringify({ redirect_uri: "https://example.com/cb" }),
        }),
      () => putAccess(clientId, HOME_ONLY, headers),
      () => app.request(`${BASE}/oauth-clients/${clientId}`, { method: "DELETE", headers }),
    ];

    for (const write of writes(hidden, asSpace(ctx.defaultSpaceId, spaceAdmin))) {
      const res = await write();
      expect(res.status, await res.clone().text()).toBe(404);
    }
    // An organization administrator holds no authority over a member's personal space (RBAC §3.6):
    // the clients of an integration homed there are as hidden from them as from anyone else.
    for (const write of writes(hidden, asSpace(ctx.defaultSpaceId))) {
      const res = await write();
      expect(res.status, await res.clone().text()).toBe(404);
    }
    // Homed in a team space again, the client the caller sees but does not govern is a 403.
    await homeIntegrationIn(ctx.defaultSpaceId);
    for (const write of writes(visible, asSpace(ctx.defaultSpaceId, reader))) {
      const res = await write();
      expect(res.status, await res.clone().text()).toBe(403);
    }
    expect(await clientRow(hidden)).toMatchObject({ redirectUri: null });
  });
});

describe("a client of an integration homed in a member's personal space", () => {
  const orgClients = () => `/api/org-integrations/${INTEGRATION}/auths/google/clients`;

  async function memberWithPersonalIntegration() {
    const member = await memberContext(ctx, "member");
    const space = await seedSpace({
      orgId: ctx.orgId,
      name: "Personal",
      ownerUserId: member.user.id,
      visibility: "private",
    });
    await homeIntegrationIn(space.id);
    return { member, headers: asSpace(space.id, member), spaceId: space.id };
  }

  it("is closed to an organization administrator: read, access, edit, delete and the organization's list answer 404", async () => {
    await memberWithPersonalIntegration();
    const plain = await seedClient("plain");
    const axis = await seedClient("axis", { access: { allTeamSpaces: true } });
    for (const clientId of [plain, axis]) {
      const calls = [
        putAccess(clientId, HOME_ONLY),
        app.request(`${BASE}/oauth-clients/${clientId}`, {
          method: "PATCH",
          headers: asSpace(ctx.defaultSpaceId),
          body: JSON.stringify({ redirect_uri: "https://example.com/cb" }),
        }),
        app.request(`${BASE}/oauth-clients/${clientId}`, {
          method: "DELETE",
          headers: asSpace(ctx.defaultSpaceId),
        }),
      ];
      for (const res of await Promise.all(calls)) {
        expect(res.status, await res.clone().text()).toBe(404);
      }
    }
    const list = await app.request(orgClients(), { headers: asSpace(ctx.defaultSpaceId) });
    expect(list.status, await list.clone().text()).toBe(404);
    expect(await clientRow(axis)).toMatchObject({ allTeamSpaces: true });
  });

  it("stays its owner's: the owner governs what touches no axis, never an axis (403, the axis needs the organization's authority too)", async () => {
    const { headers } = await memberWithPersonalIntegration();
    const plain = await seedClient("plain");
    const patched = await app.request(`${BASE}/oauth-clients/${plain}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ redirect_uri: "https://example.com/cb" }),
    });
    expect(patched.status, await patched.clone().text()).toBe(200);
    const widened = await putAccess(plain, { ...WHOLE_ORG }, headers);
    expect(widened.status, await widened.clone().text()).toBe(403);
    expect(await clientRow(plain)).toMatchObject({ allPersonalSpaces: false });
  });

  it("is governed by an organization administrator who also governs the home of a team integration", async () => {
    const client = await seedClient("team");
    const res = await putAccess(client, { ...WHOLE_ORG });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await clientRow(client)).toMatchObject({ allPersonalSpaces: true, allTeamSpaces: true });
  });
});

describe("client writes are audited in the integration's home", () => {
  it("audits an update, an access change (with each space entered or left) and a delete in the home, whatever space they are asked from", async () => {
    await homeIntegrationIn(spaceB);
    const client = await seedClient("app", { access: { spaceIds: [spaceC] } });
    const headers = asSpace(spaceC);
    const patch = await app.request(`${BASE}/oauth-clients/${client}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ redirect_uri: "https://example.com/cb" }),
    });
    expect(patch.status, await patch.clone().text()).toBe(200);
    const added = await putAccess(
      client,
      { ...HOME_ONLY, space_ids: [spaceC, ctx.defaultSpaceId] },
      headers,
    );
    expect(added.status, await added.clone().text()).toBe(200);
    const removed = await putAccess(
      client,
      { ...HOME_ONLY, space_ids: [ctx.defaultSpaceId] },
      asSpace(ctx.defaultSpaceId),
    );
    expect(removed.status, await removed.clone().text()).toBe(200);
    const del = await app.request(`${BASE}/oauth-clients/${client}`, {
      method: "DELETE",
      headers: asSpace(ctx.defaultSpaceId),
    });
    expect(del.status, await del.clone().text()).toBeLessThan(300);

    const events = await db.select().from(auditEvents).where(eq(auditEvents.orgId, ctx.orgId));
    const where = (action: string) =>
      events.filter((e) => e.action === action).map((e) => e.spaceId);
    expect(where("integration.oauth_client.updated")).toEqual([spaceB]);
    expect(where("integration.oauth_client.access_changed")).toEqual([spaceB, spaceB]);
    expect(where("integration.oauth_client.deleted")).toEqual([spaceB]);
    expect(where("integration.oauth_client.space_entered")).toEqual([ctx.defaultSpaceId]);
    // The access change leaves C; the delete leaves every space the client still reached but its home.
    expect(where("integration.oauth_client.space_left").sort()).toEqual(
      [spaceC, ctx.defaultSpaceId].sort(),
    );
  });
});
