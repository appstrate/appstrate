// SPDX-License-Identifier: Apache-2.0

/**
 * `PUT /api/packages/{scope}/{name}/home` of an integration carries its OAuth clients: they reach
 * the integration's home, so the move takes them to the new one. With `keep_in_previous_home` and a
 * team space left, that space becomes a chosen space of each client its team axis does not cover;
 * without it, each client its axes do not cover leaves the space as an access narrowing does (the
 * space's choice of it cleared, the schedules there naming a connection it minted disabled, refused
 * with 409 `connection_pinned` while an admin pin there names one). The new home leaves every
 * client's chosen spaces; a client its axes did not bring there enters it. Each client changed is
 * audited `integration.oauth_client.access_changed` under the new home,
 * `after.reason: "package_home_moved"`, with its `space_entered` / `space_left`; a personal previous
 * home is named there by its owner, never by id. With clients, the move needs
 * `integrations:configure` in both homes.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { and, eq } from "drizzle-orm";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import {
  authHeaders,
  createTestContext,
  memberContext,
  type TestContext,
} from "../../helpers/auth.ts";
import {
  seedAgent,
  seedOAuthClient,
  seedPackage,
  seedSchedule,
  seedSpace,
  seedSpaceClientChoice,
  seedSpaceGrant,
  seedSpacePackage,
  spaceClientChoice,
} from "../../helpers/seed.ts";
import { ensurePersonalSpaceFor } from "../../../src/services/spaces.ts";
import { loopbackHeaders } from "../../helpers/loopback.ts";
import { mcpInstanceDispatchHeaders } from "../../helpers/mcp.ts";
import { chosenSpaceIds as chosenOf } from "../../helpers/connection-shares.ts";
import {
  auditEvents,
  integrationConnections,
  integrationOauthClients,
  integrationPins,
  packages,
  schedules,
} from "@appstrate/db/schema";
import type { IntegrationManifest } from "@appstrate/core/integration";

const app = getTestApp();

const INTEGRATION = "@myorg/gmail";
const AUTH = "google";
const AGENT = "@myorg/agent-a";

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
    [AUTH]: {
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

let ctx: TestContext;
/** The integration's home before the move: the organization's default space, a team space. */
let spaceA: string;
let spaceB: string;
let spaceC: string;

beforeEach(async () => {
  await truncateAll();
  ctx = await createTestContext({ orgSlug: "myorg" });
  spaceA = ctx.defaultSpaceId;
  await seedPackage({
    id: INTEGRATION,
    orgId: ctx.orgId,
    type: "integration",
    source: "local",
    draftManifest: manifest,
  });
  spaceB = (await seedSpace({ orgId: ctx.orgId, name: "B" })).id;
  spaceC = (await seedSpace({ orgId: ctx.orgId, name: "C" })).id;
  for (const spaceId of [spaceA, spaceB, spaceC]) await seedSpacePackage(spaceId, INTEGRATION);
});

const moveHome = (to: string, keep: boolean, who: TestContext = ctx) =>
  app.request(`/api/packages/${INTEGRATION}/home`, {
    method: "PUT",
    headers: { ...authHeaders(who), "Content-Type": "application/json" },
    body: JSON.stringify({ home_space_id: to, keep_in_previous_home: keep }),
  });

const seedClient = (clientId: string, access?: Parameters<typeof seedOAuthClient>[0]["access"]) =>
  seedOAuthClient({
    orgId: ctx.orgId,
    integrationId: INTEGRATION,
    authKey: AUTH,
    clientId,
    access,
  });

/** The clients `spaceId` lists: those reaching it. */
async function reaching(spaceId: string): Promise<string[]> {
  const res = await app.request(`/api/integrations/${INTEGRATION}/auths/${AUTH}/clients`, {
    headers: authHeaders(ctx, { "X-Space-Id": spaceId }),
  });
  expect(res.status, await res.clone().text()).toBe(200);
  return ((await res.json()) as { data: { client_ref: string }[] }).data
    .map((c) => c.client_ref)
    .sort();
}

async function homeOfIntegration(): Promise<string | null> {
  const [row] = await db
    .select({ homeSpaceId: packages.homeSpaceId })
    .from(packages)
    .where(eq(packages.id, INTEGRATION));
  return row!.homeSpaceId;
}

const clientAudits = async (action: string) =>
  db
    .select()
    .from(auditEvents)
    .where(and(eq(auditEvents.orgId, ctx.orgId), eq(auditEvents.action, action)));

/** An org-scoped connection of the caller made in space A, minted by `clientRef`. */
async function seedMinted(clientRef: string): Promise<string> {
  const [row] = await db
    .insert(integrationConnections)
    .values({
      integrationId: INTEGRATION,
      authKey: AUTH,
      accountId: `acct-${crypto.randomUUID()}`,
      label: "Connexion 1",
      orgId: ctx.orgId,
      spaceId: null,
      originSpaceId: spaceA,
      userId: ctx.user.id,
      credentialsEncrypted: "enc",
      clientRef,
    })
    .returning({ id: integrationConnections.id });
  return row!.id;
}

describe("PUT /api/packages/{scope}/{name}/home of an integration", () => {
  it("keeping the previous team home makes it a chosen space of each client, drops the new home from them, and audits each change", async () => {
    const homeOnly = await seedClient("home-only");
    const chosenB = await seedClient("chosen-b", { spaceIds: [spaceB, spaceC] });
    const teams = await seedClient("teams", { allTeamSpaces: true });

    const res = await moveHome(spaceB, true);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await homeOfIntegration()).toBe(spaceB);

    expect(await chosenOf(homeOnly)).toEqual([spaceA]);
    // B is the home now, reached through the integration: never a chosen space.
    expect(await chosenOf(chosenB)).toEqual([spaceA, spaceC].sort());
    // The team axis already covers A.
    expect(await chosenOf(teams)).toEqual([]);
    for (const spaceId of [spaceA, spaceB]) {
      expect([spaceId, await reaching(spaceId)]).toEqual([
        spaceId,
        [homeOnly, chosenB, teams].sort(),
      ]);
    }
    expect(await reaching(spaceC)).toEqual([chosenB, teams].sort());

    const changed = await clientAudits("integration.oauth_client.access_changed");
    const byResource = new Map(changed.map((event) => [event.resourceId, event]));
    expect(changed).toHaveLength(2);
    expect(byResource.get(`${INTEGRATION}#${AUTH}#${homeOnly}`)).toMatchObject({
      spaceId: spaceB,
      before: { spaceIds: [], integrationHomeSpaceId: spaceA },
      after: {
        spaceIds: [spaceA],
        integrationHomeSpaceId: spaceB,
        leftSpaceIds: [],
        enteredSpaceIds: [spaceB],
        reason: "package_home_moved",
      },
    });
    expect(byResource.get(`${INTEGRATION}#${AUTH}#${chosenB}`)).toMatchObject({
      spaceId: spaceB,
      before: { spaceIds: [spaceB, spaceC].sort() },
      // B was chosen: it reached B already.
      after: {
        spaceIds: [spaceA, spaceC].sort(),
        enteredSpaceIds: [],
        reason: "package_home_moved",
      },
    });
    expect(await clientAudits("integration.oauth_client.space_left")).toEqual([]);
    expect(await clientAudits("integration.oauth_client.space_entered")).toMatchObject([
      { spaceId: spaceB, resourceId: `${INTEGRATION}#${AUTH}#${homeOnly}` },
    ]);
  });

  it("without keeping it, a client its axes do not cover leaves the previous home: the choice there cleared, the schedules naming what it minted disabled", async () => {
    const homeOnly = await seedClient("home-only");
    const teams = await seedClient("teams", { allTeamSpaces: true });
    await seedSpaceClientChoice(spaceA, INTEGRATION, AUTH, homeOnly);
    const minted = await seedMinted(homeOnly);
    await seedAgent({ id: AGENT, orgId: ctx.orgId });
    const schedule = await seedSchedule({
      packageId: AGENT,
      orgId: ctx.orgId,
      spaceId: spaceA,
      userId: ctx.user.id,
      connectionOverrides: { [INTEGRATION]: [minted] },
    });

    const res = await moveHome(spaceB, false);
    expect(res.status, await res.clone().text()).toBe(200);

    expect(await chosenOf(homeOnly)).toEqual([]);
    expect(await reaching(spaceB)).toEqual([homeOnly, teams].sort());
    expect(await spaceClientChoice(spaceA, INTEGRATION, AUTH)).toBeUndefined();
    const [row] = await db
      .select({ enabled: schedules.enabled })
      .from(schedules)
      .where(eq(schedules.id, schedule.id));
    expect(row).toEqual({ enabled: false });

    const [changed] = await clientAudits("integration.oauth_client.access_changed");
    expect(changed).toMatchObject({
      spaceId: spaceB,
      resourceId: `${INTEGRATION}#${AUTH}#${homeOnly}`,
      after: {
        spaceIds: [],
        leftSpaceIds: [spaceA],
        enteredSpaceIds: [spaceB],
        reason: "package_home_moved",
      },
    });
    expect(
      (await clientAudits("integration.oauth_client.space_left")).map((e) => e.spaceId),
    ).toEqual([spaceA]);
    const [moved] = await clientAudits("package.home_space_changed");
    expect(moved?.after).toMatchObject({
      homeSpaceId: spaceB,
      disabledScheduleIds: expect.arrayContaining([schedule.id]),
    });
  });

  it("refuses (409 connection_pinned) while an admin pin in the previous home names a connection a leaving client minted, and writes nothing", async () => {
    const homeOnly = await seedClient("home-only", { spaceIds: [spaceC] });
    const minted = await seedMinted(homeOnly);
    await seedAgent({ id: AGENT, orgId: ctx.orgId });
    await db.insert(integrationPins).values({
      spaceId: spaceA,
      packageId: AGENT,
      integrationId: INTEGRATION,
      userId: null,
      connectionIds: [minted],
    });

    const res = await moveHome(spaceB, false);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe("connection_pinned");

    expect(await homeOfIntegration()).toBe(spaceA);
    expect(await chosenOf(homeOnly)).toEqual([spaceC]);
    expect(await reaching(spaceA)).toEqual([homeOnly]);
    expect(await clientAudits("integration.oauth_client.access_changed")).toEqual([]);
    expect(await clientAudits("package.home_space_changed")).toEqual([]);
  });

  it("audits a client that keeps its chosen space while entering the new home, never names a personal previous home by id, and keeps the clients its owner's team still derives there", async () => {
    const personal = await ensurePersonalSpaceFor(ctx.orgId, ctx.user.id);
    await db.update(packages).set({ homeSpaceId: personal.id }).where(eq(packages.id, INTEGRATION));
    await seedSpacePackage(personal.id, INTEGRATION);
    const chosen = await seedClient("chosen-c", { spaceIds: [spaceC] });
    const homeOnly = await seedClient("home-only");

    const res = await moveHome(spaceB, false);
    expect(res.status, await res.clone().text()).toBe(200);

    const changed = await clientAudits("integration.oauth_client.access_changed");
    const byResource = new Map(changed.map((event) => [event.resourceId, event]));
    expect(changed).toHaveLength(2);
    // Its access is unchanged: only its reach, leaving the personal home and entering B.
    expect(byResource.get(`${INTEGRATION}#${AUTH}#${chosen}`)).toMatchObject({
      spaceId: spaceB,
      before: { spaceIds: [spaceC] },
      after: { spaceIds: [spaceC], leftSpaceIds: [], enteredSpaceIds: [spaceB] },
    });
    // It left the personal home: named by its owner, as the package's own event names it.
    expect(byResource.get(`${INTEGRATION}#${AUTH}#${homeOnly}`)).toMatchObject({
      spaceId: spaceB,
      before: { integrationHomeSpaceId: null, integrationHomeOwnerUserId: ctx.user.id },
      after: { leftSpaceIds: [], enteredSpaceIds: [spaceB] },
    });
    expect(JSON.stringify(changed)).not.toContain(personal.id);
    // Promoting a personal draft keeps it at home: its owner runs agents in B, the new home, so the
    // personal space still derives both clients and none leaves it (no connection withdrawn there).
    expect(await clientAudits("integration.oauth_client.space_left")).toEqual([]);
    expect(await reaching(personal.id)).toEqual([chosen, homeOnly].sort());
    expect(
      (await clientAudits("integration.oauth_client.space_entered")).map((e) => e.spaceId),
    ).toEqual([spaceB, spaceB]);
  });

  it("requires integrations:configure in both homes (403), on top of the write permission, whatever its clients", async () => {
    const grantBoth = async (permissions: string[]) => {
      const member = await memberContext(ctx, "member");
      for (const spaceId of [spaceA, spaceB]) {
        await seedSpaceGrant({ orgId: ctx.orgId, spaceId, userId: member.user.id, permissions });
      }
      return member;
    };
    const writer = await grantBoth(["integrations:read", "integrations:write"]);
    const client = await seedClient("home-only");

    const refused = await moveHome(spaceB, false, writer);
    expect(refused.status, await refused.clone().text()).toBe(403);
    expect(await homeOfIntegration()).toBe(spaceA);
    expect(await chosenOf(client)).toEqual([]);
    expect(await clientAudits("package.home_space_changed")).toEqual([]);

    // The home governs the clients it may get: a client-less integration asks the same.
    await db.delete(integrationOauthClients).where(eq(integrationOauthClients.id, client));
    const stillRefused = await moveHome(spaceB, false, writer);
    expect(stillRefused.status, await stillRefused.clone().text()).toBe(403);
    expect(((await stillRefused.json()) as { detail: string }).detail).toContain(
      "'integrations:configure' in both its current and its new home space",
    );
    expect(await homeOfIntegration()).toBe(spaceA);

    const governor = await grantBoth([
      "integrations:read",
      "integrations:write",
      "integrations:configure",
    ]);
    const moved = await moveHome(spaceB, false, governor);
    expect(moved.status, await moved.clone().text()).toBe(200);
    expect(await homeOfIntegration()).toBe(spaceB);
  });
  /** A home move to B, sent with `headers` entering `enter`. */
  const moveWith = (headers: Record<string, string>, enter: string) =>
    app.request(`/api/packages/${INTEGRATION}/home`, {
      method: "PUT",
      headers: { ...headers, "X-Space-Id": enter, "Content-Type": "application/json" },
      body: JSON.stringify({ home_space_id: spaceB, keep_in_previous_home: false }),
    });

  it("refuses (403) an MCP instance token of a writer without integrations:configure, and moves for an administrator's", async () => {
    const writer = await memberContext(ctx, "member");
    for (const spaceId of [spaceA, spaceB]) {
      await seedSpaceGrant({
        orgId: ctx.orgId,
        spaceId,
        userId: writer.user.id,
        permissions: ["integrations:read", "integrations:write"],
      });
    }
    await seedClient("home-only");

    const refused = await moveWith(await mcpInstanceDispatchHeaders(app, writer), spaceA);
    expect(refused.status, await refused.clone().text()).toBe(403);
    expect(((await refused.json()) as { detail: string }).detail).toContain("OAuth clients");
    expect(await homeOfIntegration()).toBe(spaceA);

    const moved = await moveWith(await mcpInstanceDispatchHeaders(app, ctx), spaceA);
    expect(moved.status, await moved.clone().text()).toBe(200);
    expect(await homeOfIntegration()).toBe(spaceB);
  });

  it("refuses (403) the chat's loopback bearer bound to both homes: it governs only the space it entered", async () => {
    await seedClient("home-only");
    const bound = loopbackHeaders(ctx, ctx.orgId, {
      orgRole: "owner",
      permissions: ["integrations:read", "integrations:write", "integrations:configure"],
      spaceIds: [spaceA, spaceB],
    });

    const res = await moveWith(bound, spaceB);
    expect(res.status, await res.clone().text()).toBe(403);
    expect(await homeOfIntegration()).toBe(spaceA);
    expect(await clientAudits("integration.oauth_client.access_changed")).toEqual([]);
  });
});
