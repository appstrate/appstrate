// SPDX-License-Identifier: Apache-2.0

/**
 * `GET …/connections/{connectionId}/audience` and its `/api/me` twin: the people a connection
 * reaches, for its owner, named exactly as the members route would name them to the owner and
 * otherwise counted under one opaque id per person.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll, db } from "../../helpers/db.ts";
import {
  createTestContext,
  authHeaders,
  createTestUser,
  addOrgMember,
  type TestContext,
} from "../../helpers/auth.ts";
import { seedPackage, seedSpace, seedSpaceMember } from "../../helpers/seed.ts";
import { integrationConnections, spacePackages } from "@appstrate/db/schema";
import {
  localIntegrationManifest,
  httpHeaderDelivery,
} from "../../helpers/integration-manifests.ts";

const app = getTestApp();

interface Audience {
  object: string;
  spaces: { id: string; open: boolean; member_ids: string[] }[];
  people: { id: string; name: string }[];
}

describe("GET …/connections/{connectionId}/audience", () => {
  let ctx: TestContext;
  let alice: Awaited<ReturnType<typeof createTestUser>>;
  let bob: Awaited<ReturnType<typeof createTestUser>>;
  let financeId: string;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "myorg" });
    await seedPackage({
      id: "@myorg/gmail",
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      homeSpaceId: ctx.defaultSpaceId,
      draftManifest: localIntegrationManifest({
        name: "@myorg/gmail",
        version: "0.1.0",
        displayName: "Gmail",
        description: "Gmail integration",
        auths: {
          api: {
            type: "api_key",
            authorizedUris: ["https://gmail.googleapis.com/**"],
            delivery: httpHeaderDelivery({
              name: "Authorization",
              prefix: "Bearer ",
              field: "api_key",
            }),
          },
        },
      }),
    });
    await db
      .insert(spacePackages)
      .values({ enabled: true, spaceId: ctx.defaultSpaceId, packageId: "@myorg/gmail" });
    alice = await createTestUser({ email: "alice@myorg.test", name: "Alice" });
    bob = await createTestUser({ email: "bob@myorg.test", name: "Bob" });
    await addOrgMember(ctx.orgId, alice.id, "member");
    await addOrgMember(ctx.orgId, bob.id, "member");
    // A closed team space: only its explicit members (and the org's owners/admins) reach it.
    const finance = await seedSpace({ orgId: ctx.orgId, name: "Finance", visibility: "closed" });
    financeId = finance.id;
    await seedSpaceMember({ spaceId: financeId, userId: alice.id, presetRole: "builder" });
    await seedSpaceMember({ spaceId: financeId, userId: bob.id, presetRole: "viewer" });
  });

  async function seedConnection(userId: string): Promise<string> {
    const [row] = await db
      .insert(integrationConnections)
      .values({
        integrationId: "@myorg/gmail",
        authKey: "api",
        accountId: `acct-${crypto.randomUUID().slice(0, 8)}`,
        orgId: ctx.orgId,
        spaceId: null,
        userId,
        credentialsEncrypted: "x",
        scopesGranted: [],
        label: `Connexion ${crypto.randomUUID().slice(0, 8)}`,
      })
      .returning({ id: integrationConnections.id });
    return row!.id;
  }

  function spaceDoor(connectionId: string, headers: Record<string, string>) {
    return app.request(`/api/integrations/@myorg/gmail/connections/${connectionId}/audience`, {
      headers,
    });
  }

  function aliceHeaders(): Record<string, string> {
    return { Cookie: alice.cookie, "X-Org-Id": ctx.orgId, "X-Space-Id": ctx.defaultSpaceId };
  }

  const spaceOf = (audience: Audience, id: string) => audience.spaces.find((s) => s.id === id)!;

  it("names everyone to an organization owner, the owner excluded, and marks open spaces", async () => {
    const connectionId = await seedConnection(ctx.user.id);

    const res = await spaceDoor(connectionId, authHeaders(ctx));

    expect(res.status, await res.clone().text()).toBe(200);
    const audience = (await res.json()) as Audience;
    expect(audience.object).toBe("connection_audience");
    const general = spaceOf(audience, ctx.defaultSpaceId);
    expect(general.open).toBe(true);
    expect(new Set(general.member_ids)).toEqual(new Set([alice.id, bob.id]));
    const finance = spaceOf(audience, financeId);
    expect(finance.open).toBe(false);
    expect(new Set(finance.member_ids)).toEqual(new Set([alice.id, bob.id]));
    expect(audience.people).toEqual([
      { id: alice.id, name: "Alice" },
      { id: bob.id, name: "Bob" },
    ]);
    expect(audience.spaces.flatMap((s) => s.member_ids)).not.toContain(ctx.user.id);
  });

  it("counts, without naming, the people a plain member may not list, once per person", async () => {
    const connectionId = await seedConnection(alice.id);

    const res = await spaceDoor(connectionId, aliceHeaders());

    expect(res.status, await res.clone().text()).toBe(200);
    const audience = (await res.json()) as Audience;
    expect(audience.people).toEqual([]);
    const ids = audience.spaces.flatMap((s) => s.member_ids);
    expect(ids.every((id) => id.startsWith("hidden_"))).toBe(true);
    expect(ids).not.toContain(alice.id);
    expect(ids).not.toContain(bob.id);
    // The org owner and Bob reach the default space; Bob reaches Finance too, under the same id.
    const general = spaceOf(audience, ctx.defaultSpaceId).member_ids;
    const finance = spaceOf(audience, financeId).member_ids;
    expect(general).toHaveLength(2);
    expect(new Set([...general, ...finance]).size).toBe(2);
  });

  it("answers the same on the account door", async () => {
    const connectionId = await seedConnection(alice.id);

    const res = await app.request(`/api/me/connections/${connectionId}/audience`, {
      headers: { Cookie: alice.cookie, "X-Org-Id": ctx.orgId },
    });

    expect(res.status, await res.clone().text()).toBe(200);
    const audience = (await res.json()) as Audience;
    expect(audience.spaces.map((s) => s.id).sort()).toEqual([ctx.defaultSpaceId, financeId].sort());
    expect(audience.people).toEqual([]);
  });

  it("403s a reader who reaches the connection without owning it", async () => {
    const connectionId = await seedConnection(ctx.user.id);
    await db
      .insert(spacePackages)
      .values({ enabled: true, spaceId: financeId, packageId: "@myorg/gmail" })
      .onConflictDoNothing();
    const share = await app.request(
      `/api/integrations/@myorg/gmail/connections/${connectionId}/shares/${ctx.defaultSpaceId}`,
      { method: "PUT", headers: authHeaders(ctx) },
    );
    expect(share.status, await share.clone().text()).toBe(204);

    const res = await spaceDoor(connectionId, aliceHeaders());

    expect(res.status).toBe(403);
  });

  it("404s a connection the caller does not reach", async () => {
    const connectionId = await seedConnection(ctx.user.id);

    const res = await spaceDoor(connectionId, aliceHeaders());

    expect(res.status).toBe(404);
  });
});
