// SPDX-License-Identifier: Apache-2.0

/**
 * `GET …/connections/{connectionId}/audience` and its `/api/me` twin: the people a connection
 * reaches, for its owner. Each space counts its people and names, in that space alone, those the
 * members route would name to the owner there.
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
import { seedApiKey, seedPackage, seedSpace, seedSpaceMember } from "../../helpers/seed.ts";
import { eq } from "drizzle-orm";
import { integrationConnections, spaceMembers, spacePackages } from "@appstrate/db/schema";
import {
  localIntegrationManifest,
  httpHeaderDelivery,
} from "../../helpers/integration-manifests.ts";

const app = getTestApp();

interface Audience {
  object: string;
  spaces: {
    id: string;
    open: boolean;
    member_count: number;
    people: { id: string; name: string }[];
  }[];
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

  async function audienceOf(res: Response): Promise<Audience> {
    expect(res.status, await res.clone().text()).toBe(200);
    return (await res.json()) as Audience;
  }

  it("names everyone to an organization owner, the owner excluded, an open space included", async () => {
    const audience = await audienceOf(
      await spaceDoor(await seedConnection(ctx.user.id), authHeaders(ctx)),
    );

    expect(audience.object).toBe("connection_audience");
    expect(spaceOf(audience, ctx.defaultSpaceId)).toEqual({
      id: ctx.defaultSpaceId,
      open: true,
      member_count: 2,
      people: [
        { id: alice.id, name: "Alice" },
        { id: bob.id, name: "Bob" },
      ],
    });
    expect(spaceOf(audience, financeId)).toEqual({
      id: financeId,
      open: false,
      member_count: 2,
      people: [
        { id: alice.id, name: "Alice" },
        { id: bob.id, name: "Bob" },
      ],
    });
  });

  it("counts, without naming, the people of a space whose members the owner may not list", async () => {
    // Alice is a builder in Finance: no `space-members:read` there.
    const audience = await audienceOf(
      await spaceDoor(await seedConnection(alice.id), aliceHeaders()),
    );

    // Bob, and the org owner who reaches every non-private space.
    expect(spaceOf(audience, financeId)).toMatchObject({ member_count: 2, people: [] });
    expect(JSON.stringify(audience)).not.toContain(bob.id);
  });

  it("names a person only in the space that discloses them", async () => {
    await db.delete(spaceMembers).where(eq(spaceMembers.userId, alice.id));
    await seedSpaceMember({ spaceId: financeId, userId: alice.id, presetRole: "admin" });
    const ops = await seedSpace({ orgId: ctx.orgId, name: "Ops", visibility: "closed" });
    await seedSpaceMember({ spaceId: ops.id, userId: alice.id, presetRole: "builder" });
    await seedSpaceMember({ spaceId: ops.id, userId: bob.id, presetRole: "viewer" });

    const audience = await audienceOf(
      await spaceDoor(await seedConnection(alice.id), aliceHeaders()),
    );

    expect(spaceOf(audience, financeId).people.map((p) => p.id)).toContain(bob.id);
    // Ops does not let Alice list its members: Bob's place there stays unknown.
    expect(spaceOf(audience, ops.id)).toEqual({
      id: ops.id,
      open: false,
      member_count: 2,
      people: [],
    });
  });

  it("names the explicit members only, to a guest who may list a space but not the directory", async () => {
    const carol = await createTestUser({ email: "carol@myorg.test", name: "Carol" });
    await addOrgMember(ctx.orgId, carol.id, "guest");
    await seedSpaceMember({ spaceId: financeId, userId: carol.id, presetRole: "admin" });
    await db
      .insert(spacePackages)
      .values({ enabled: true, spaceId: financeId, packageId: "@myorg/gmail" });

    const audience = await audienceOf(
      await spaceDoor(await seedConnection(carol.id), {
        Cookie: carol.cookie,
        "X-Org-Id": ctx.orgId,
        "X-Space-Id": financeId,
      }),
    );

    // Alice and Bob were added to Finance; the org owner reaches it through their org role.
    expect(spaceOf(audience, financeId)).toEqual({
      id: financeId,
      open: false,
      member_count: 3,
      people: [
        { id: alice.id, name: "Alice" },
        { id: bob.id, name: "Bob" },
      ],
    });
  });

  it("keeps to the spaces a pinned API key may name", async () => {
    const key = await seedApiKey({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      scopes: ["integrations:read", "integrations:connect"],
    });

    const audience = await audienceOf(
      await spaceDoor(await seedConnection(ctx.user.id), {
        Authorization: `Bearer ${key.rawKey}`,
        "X-Space-Id": ctx.defaultSpaceId,
      }),
    );

    expect(audience.spaces.map((s) => s.id)).toEqual([ctx.defaultSpaceId]);
  });

  it("answers the same on the account door", async () => {
    const connectionId = await seedConnection(alice.id);

    const res = await app.request(`/api/me/connections/${connectionId}/audience`, {
      headers: { Cookie: alice.cookie, "X-Org-Id": ctx.orgId },
    });

    const audience = await audienceOf(res);
    expect(audience.spaces.map((s) => s.id).sort()).toEqual([ctx.defaultSpaceId, financeId].sort());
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
