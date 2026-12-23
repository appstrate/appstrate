// SPDX-License-Identifier: Apache-2.0

/**
 * `reconnect_space_id` on the account surface, which acts from no space: a renewal is started in a
 * space where its owner holds `integrations:connect` and the row serves, its own or origin space
 * first. Without one the list withholds `reconnect`, rather than offer a kickoff that answers 403,
 * and says why (`reconnect_blocked_by`). A dead row whose account is not identified names a space to
 * connect its replacement in (`replacement_space_id`).
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import type { MeConnectionSourceGroup } from "@appstrate/shared-types";
import { PLACEHOLDER_ACCOUNT_ID } from "@appstrate/core/integration";
import { integrationConnections, orgPackageSettings } from "@appstrate/db/schema";
import { getTestApp } from "../../helpers/app.ts";
import { countTestSelects, truncateAll } from "../../helpers/db.ts";
import {
  authHeaders,
  createTestContext,
  memberContext,
  type TestContext,
} from "../../helpers/auth.ts";
import {
  httpHeaderDelivery,
  localIntegrationManifest,
} from "../../helpers/integration-manifests.ts";
import {
  seedApiKey,
  seedEndUser,
  seedOAuthClient,
  seedPackage,
  seedPackageShare,
  seedPublishedVersion,
  seedSpace,
  seedSpaceClientChoice,
  seedSpaceMember,
  seedSpacePackage,
} from "../../helpers/seed.ts";
import { seedShares } from "../../helpers/connection-shares.ts";

const app = getTestApp();

const packageId = "@reorg/mail";
let owner: TestContext;

beforeEach(async () => {
  await truncateAll();
  owner = await createTestContext();
  await seedPackage({
    id: packageId,
    orgId: owner.orgId,
    type: "integration",
    draftManifest: localIntegrationManifest({
      name: packageId,
      auths: { api: { type: "api_key" } },
    }),
  });
});

async function seedConnection(
  actor: { userId: string } | { endUserId: string },
  where: { spaceId: string | null; originSpaceId: string | null },
  flag?: { cause: "refresh_token_revoked"; at: Date },
  label = "Mail",
  accountId = "alice@example.test",
): Promise<string> {
  const [row] = await db
    .insert(integrationConnections)
    .values({
      integrationId: packageId,
      authKey: "api",
      accountId,
      orgId: owner.orgId,
      ...where,
      ...actor,
      credentialsEncrypted: "x",
      scopesGranted: [],
      requestedScopes: ["mail.send"],
      label,
      ...(flag
        ? {
            needsReconnection: true,
            needsReconnectionCause: flag.cause,
            needsReconnectionAt: flag.at,
          }
        : {}),
    })
    .returning({ id: integrationConnections.id });
  return row!.id;
}

async function listed(headers: Record<string, string>, connectionId: string) {
  const res = await app.request("/api/me/connections", { headers });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { data: MeConnectionSourceGroup[] };
  return body.data.flatMap((g) => g.connections).find((c) => c.connection_id === connectionId)!;
}

async function expectRenewal(
  headers: Record<string, string>,
  connectionId: string,
  expectedSpace: string,
) {
  const row = await listed(headers, connectionId);
  expect(row.requested_scopes).toEqual(["mail.send"]);
  expect(row.allowed_actions).toContain("reconnect");
  expect(row.reconnect_space_id).toBe(expectedSpace);
  expect(row.reconnect_blocked_by).toBeNull();
  expect(row.replacement_space_id).toBeNull();
  const start = await app.request(`/api/integrations/${packageId}/auths/api/connect/session`, {
    method: "POST",
    headers: {
      ...headers,
      "X-Space-Id": row.reconnect_space_id!,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ connection_id: connectionId }),
  });
  expect(start.status).toBe(200);
}

describe("GET /api/me/connections: where a renewal starts", () => {
  it("renews a row serving the whole org in the space it was made in", async () => {
    const gestion = await seedSpace({ orgId: owner.orgId, name: "Gestion" });
    const id = await seedConnection(
      { userId: owner.user.id },
      { spaceId: null, originSpaceId: gestion.id },
    );
    await seedPackageShare(gestion.id, packageId);
    await expectRenewal(authHeaders(owner), id, gestion.id);
  });

  it.skipIf(process.env.TEST_TIER !== "0")(
    "reads where the row serves in as many statements for six placements as for one",
    async () => {
      const spaceIds: string[] = [];
      for (let i = 0; i < 6; i++) {
        spaceIds.push((await seedSpace({ orgId: owner.orgId, name: `Placed ${i}` })).id);
      }
      const id = await seedConnection(
        { userId: owner.user.id },
        { spaceId: null, originSpaceId: spaceIds[0]! },
      );
      const reads = async () => {
        await listed(authHeaders(owner), id);
        return countTestSelects(() => listed(authHeaders(owner), id));
      };
      await seedPackageShare(spaceIds[0]!, packageId);
      const one = await reads();
      for (const spaceId of spaceIds.slice(1)) await seedPackageShare(spaceId, packageId);
      expect(await reads()).toBe(one);
    },
  );

  it("withholds reconnect where its owner may connect in no space the row serves", async () => {
    const viewer = await memberContext(owner, "member", "viewer");
    const id = await seedConnection(
      { userId: viewer.user.id },
      {
        spaceId: owner.defaultSpaceId,
        originSpaceId: null,
      },
    );
    const row = await listed(authHeaders(viewer), id);
    expect(row.allowed_actions).not.toContain("reconnect");
    expect(row.reconnect_space_id).toBeNull();
    expect(row.reconnect_blocked_by).toBe("no_space");
    expect(row.replacement_space_id).toBeNull();
  });

  it("starts it in another space of the org when the origin no longer admits a connect", async () => {
    const viewer = await memberContext(owner, "member", "viewer");
    const team = await seedSpace({ orgId: owner.orgId, name: "Team", visibility: "closed" });
    await seedSpaceMember({ spaceId: team.id, userId: viewer.user.id, presetRole: "runner" });
    const id = await seedConnection(
      { userId: viewer.user.id },
      {
        spaceId: null,
        originSpaceId: owner.defaultSpaceId,
      },
    );
    // The team grants connect, but the integration is not placed there yet.
    const before = await listed(authHeaders(viewer), id);
    expect(before.reconnect_space_id).toBeNull();
    expect(before.allowed_actions).not.toContain("reconnect");
    await seedPackageShare(team.id, packageId);
    await expectRenewal(authHeaders(viewer), id, team.id);
  });

  it("falls back from an unplaced origin to the integration's home", async () => {
    const origin = await seedSpace({ orgId: owner.orgId, name: "Previous origin" });
    const id = await seedConnection(
      { userId: owner.user.id },
      { spaceId: null, originSpaceId: origin.id },
    );
    await expectRenewal(authHeaders(owner), id, owner.defaultSpaceId);
  });

  it("serves the recorded death cause and its date, or null/null for a live row", async () => {
    const where = { spaceId: owner.defaultSpaceId, originSpaceId: null };
    const flaggedId = await seedConnection({ userId: owner.user.id }, where, {
      cause: "refresh_token_revoked",
      at: new Date("2026-03-01T10:00:00.000Z"),
    });
    const liveId = await seedConnection({ userId: owner.user.id }, where, undefined, "Mail live");
    expect(await listed(authHeaders(owner), flaggedId)).toMatchObject({
      needs_reconnection: true,
      needs_reconnection_cause: "refresh_token_revoked",
      needs_reconnection_at: "2026-03-01T10:00:00.000Z",
    });
    expect(await listed(authHeaders(owner), liveId)).toMatchObject({
      needs_reconnection: false,
      needs_reconnection_cause: null,
      needs_reconnection_at: null,
    });
  });

  it("withholds renewal when the published integration no longer declares the row's auth", async () => {
    const id = await seedConnection(
      { userId: owner.user.id },
      { spaceId: owner.defaultSpaceId, originSpaceId: null },
    );
    await seedPublishedVersion(packageId, "2.0.0", {
      manifest: localIntegrationManifest({
        name: packageId,
        version: "2.0.0",
        auths: { other: { type: "api_key" } },
      }),
    });
    const row = await listed(authHeaders(owner), id);
    expect(row.allowed_actions).not.toContain("reconnect");
    expect(row.reconnect_space_id).toBeNull();
  });

  it("uses the pinned space and the key issuer's effective grants for an end user", async () => {
    const spaceId = owner.defaultSpaceId;
    const endUser = await seedEndUser({ orgId: owner.orgId, spaceId });
    const id = await seedConnection({ endUserId: endUser.id }, { spaceId, originSpaceId: null });
    // A credential bound to the space lists only what the space runs.
    await seedSpacePackage(spaceId, packageId);
    async function endUserHeaders(issuer: TestContext) {
      const key = await seedApiKey({
        orgId: owner.orgId,
        spaceId,
        createdBy: issuer.user.id,
        scopes: ["integrations:read", "integrations:connect"],
      });
      return { Authorization: `Bearer ${key.rawKey}`, "Appstrate-User": endUser.id };
    }
    await expectRenewal(await endUserHeaders(owner), id, spaceId);
    const viewer = await memberContext(owner, "member", "viewer");
    const row = await listed(await endUserHeaders(viewer), id);
    expect(row.allowed_actions).not.toContain("reconnect");
    expect(row.reconnect_space_id).toBeNull();
  });

  it("skips a space where several OAuth clients reach and none is its default, for one that resolves", async () => {
    const { gestion, team, client } = await seedOAuthSpaces();
    const minting = await seedOAuthClient({
      ...client,
      access: { spaceIds: [gestion.id, team.id] },
    });
    // A second client in the origin and no default there: a connect there would be a 409.
    await seedOAuthClient({ ...client, access: { spaceIds: [gestion.id] } });
    const id = await seedOAuthConnection(gestion.id, minting);
    expect((await listed(authHeaders(owner), id)).reconnect_space_id).toBe(team.id);
  });

  it("skips a space whose default client does not reach every space the row is used in", async () => {
    const { gestion, team, client } = await seedOAuthSpaces();
    const minting = await seedOAuthClient({
      ...client,
      access: { spaceIds: [gestion.id, team.id] },
    });
    // The origin's default reaches the origin alone; the row is also shared into the team.
    const originOnly = await seedOAuthClient({ ...client, access: { spaceIds: [gestion.id] } });
    await seedSpaceClientChoice(gestion.id, OAUTH_ID, "google", originOnly);
    const id = await seedOAuthConnection(gestion.id, minting);
    await seedShares(id, [team.id]);
    expect((await listed(authHeaders(owner), id)).reconnect_space_id).toBe(team.id);
  });

  it("skips a space whose default adopts a platform client the deployment no longer provides", async () => {
    const { gestion, team, client } = await seedOAuthSpaces();
    const minting = await seedOAuthClient({
      ...client,
      access: { spaceIds: [gestion.id, team.id] },
    });
    // The origin chose an adoption: a connect there answers 409 system_client_unavailable.
    const adoption = await seedOAuthClient({
      ...client,
      access: { spaceIds: [gestion.id] },
      systemClientRef: "retired-platform-client",
    });
    await seedSpaceClientChoice(gestion.id, OAUTH_ID, "google", adoption);
    const id = await seedOAuthConnection(gestion.id, minting);
    expect((await listed(authHeaders(owner), id)).reconnect_space_id).toBe(team.id);
  });

  it("offers to replace a dead row no client can renew: its replacement is used nowhere yet", async () => {
    const { gestion, team, client } = await seedOAuthSpaces();
    const minting = await seedOAuthClient({
      ...client,
      access: { spaceIds: [gestion.id, team.id] },
    });
    // Each space's default reaches that space alone, and the row is shared into both.
    for (const spaceId of [gestion.id, team.id]) {
      const local = await seedOAuthClient({ ...client, access: { spaceIds: [spaceId] } });
      await seedSpaceClientChoice(spaceId, OAUTH_ID, "google", local);
    }
    const id = await seedOAuthConnection(gestion.id, minting);
    await seedShares(id, [gestion.id, team.id]);
    const blocked = { reconnect_space_id: null, reconnect_blocked_by: "no_space" };
    expect(await listed(authHeaders(owner), id)).toMatchObject({
      ...blocked,
      replacement_space_id: null,
    });
    await db
      .update(integrationConnections)
      .set({
        needsReconnection: true,
        needsReconnectionCause: "refresh_token_revoked",
        needsReconnectionAt: new Date("2026-03-01T10:00:00.000Z"),
      })
      .where(eq(integrationConnections.id, id));
    expect(await listed(authHeaders(owner), id)).toMatchObject({
      ...blocked,
      replacement_space_id: gestion.id,
    });
  });
});

describe("GET /api/me/connections: a row whose account is not identified", () => {
  const DEAD = {
    cause: "refresh_token_revoked",
    at: new Date("2026-03-01T10:00:00.000Z"),
  } as const;

  async function seedUnidentified(
    userId: string,
    originSpaceId: string,
    flag: typeof DEAD | undefined,
  ) {
    return seedConnection(
      { userId },
      { spaceId: null, originSpaceId },
      flag,
      "Key",
      PLACEHOLDER_ACCOUNT_ID,
    );
  }

  const block = (spaceId: string | null) =>
    spaceId === null
      ? db
          .insert(orgPackageSettings)
          .values({ orgId: owner.orgId, packageId, blockUserConnections: true })
      : seedSpacePackage(spaceId, packageId, { blockUserConnections: true });

  /** The kickoff of a new connection the row's menu sends. */
  const startReplacement = (ctx: TestContext, spaceId: string) =>
    app.request(`/api/integrations/${packageId}/auths/api/connect/session`, {
      method: "POST",
      headers: {
        ...authHeaders(ctx),
        "X-Space-Id": spaceId,
        "Content-Type": "application/json",
      },
      body: "{}",
    });

  it("says why a live one is not renewed, and names no replacement", async () => {
    const id = await seedUnidentified(owner.user.id, owner.defaultSpaceId, undefined);
    const row = await listed(authHeaders(owner), id);
    expect(row.allowed_actions).not.toContain("reconnect");
    expect(row).toMatchObject({
      reconnect_space_id: null,
      reconnect_blocked_by: "unidentified_account",
      replacement_space_id: null,
    });
  });

  it("names the space a dead one is replaced in, its origin first", async () => {
    const gestion = await seedSpace({ orgId: owner.orgId, name: "Gestion" });
    await seedPackageShare(gestion.id, packageId);
    const id = await seedUnidentified(owner.user.id, gestion.id, DEAD);
    const row = await listed(authHeaders(owner), id);
    expect(row).toMatchObject({
      reconnect_space_id: null,
      reconnect_blocked_by: "unidentified_account",
      replacement_space_id: gestion.id,
    });
    expect((await startReplacement(owner, row.replacement_space_id!)).status).toBe(200);
  });

  it("skips a space blocking personal connections, even the one it was made in", async () => {
    const member = await memberContext(owner, "member", "runner");
    const team = await seedSpace({ orgId: owner.orgId, name: "Team" });
    await seedSpaceMember({ spaceId: team.id, userId: member.user.id, presetRole: "runner" });
    await seedPackageShare(team.id, packageId);
    await block(owner.defaultSpaceId);
    const id = await seedUnidentified(member.user.id, owner.defaultSpaceId, DEAD);
    const row = await listed(authHeaders(member), id);
    expect(row.replacement_space_id).toBe(team.id);
    expect((await startReplacement(member, team.id)).status).toBe(200);
    expect((await startReplacement(member, owner.defaultSpaceId)).status).toBe(403);
    // Whoever configures the space lifts its block.
    const own = await seedUnidentified(owner.user.id, owner.defaultSpaceId, DEAD);
    expect((await listed(authHeaders(owner), own)).replacement_space_id).toBe(owner.defaultSpaceId);
  });

  it("names none under the organization's block, which its administrators lift", async () => {
    const member = await memberContext(owner, "member", "runner");
    await block(null);
    const id = await seedUnidentified(member.user.id, owner.defaultSpaceId, DEAD);
    const row = await listed(authHeaders(member), id);
    expect(row.reconnect_blocked_by).toBe("unidentified_account");
    expect(row.replacement_space_id).toBeNull();
    expect((await startReplacement(member, owner.defaultSpaceId)).status).toBe(403);
    const own = await seedUnidentified(owner.user.id, owner.defaultSpaceId, DEAD);
    expect((await listed(authHeaders(owner), own)).replacement_space_id).toBe(owner.defaultSpaceId);
    expect((await startReplacement(owner, owner.defaultSpaceId)).status).toBe(200);
  });
});

const OAUTH_ID = "@reorg/oauth";

/** An oauth2 integration placed in two team spaces, Gestion and Team. */
async function seedOAuthSpaces() {
  await seedPackage({
    id: OAUTH_ID,
    orgId: owner.orgId,
    type: "integration",
    draftManifest: localIntegrationManifest({
      name: OAUTH_ID,
      auths: {
        google: {
          type: "oauth2",
          authorizationEndpoint: "https://accounts.example.com/authorize",
          tokenEndpoint: "https://accounts.example.com/token",
          authorizedUris: ["https://api.example.com/**"],
          delivery: httpHeaderDelivery({
            name: "Authorization",
            prefix: "Bearer ",
            field: "access_token",
          }),
        },
      },
    }),
  });
  const gestion = await seedSpace({ orgId: owner.orgId, name: "Gestion" });
  const team = await seedSpace({ orgId: owner.orgId, name: "Team" });
  for (const spaceId of [gestion.id, team.id]) await seedPackageShare(spaceId, OAUTH_ID);
  return {
    gestion,
    team,
    client: { orgId: owner.orgId, integrationId: OAUTH_ID, authKey: "google" },
  };
}

/** The owner's org-scoped connection of the oauth2 integration, made in `originSpaceId`. */
async function seedOAuthConnection(originSpaceId: string, clientRef: string): Promise<string> {
  const [row] = await db
    .insert(integrationConnections)
    .values({
      integrationId: OAUTH_ID,
      authKey: "google",
      accountId: "alice@example.test",
      orgId: owner.orgId,
      spaceId: null,
      originSpaceId,
      userId: owner.user.id,
      clientRef,
      credentialsEncrypted: "x",
      scopesGranted: [],
      label: "Google",
    })
    .returning({ id: integrationConnections.id });
  return row!.id;
}
