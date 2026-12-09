// SPDX-License-Identifier: Apache-2.0

/**
 * `block_user_connections` of an integration is the space's own block; the block in force for the
 * caller is `user_connections_blocked` / `user_connections_blocked_by`, on the list and the detail.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { orgPackageSettings } from "@appstrate/db/schema";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import {
  authHeaders,
  createTestContext,
  memberContext,
  type TestContext,
} from "../../helpers/auth.ts";
import { seedPackage, seedSpacePackage } from "../../helpers/seed.ts";
import {
  httpHeaderDelivery,
  localIntegrationManifest,
} from "../../helpers/integration-manifests.ts";

const app = getTestApp();
const INTEGRATION = "@acme/svc";

let ctx: TestContext;

beforeEach(async () => {
  await truncateAll();
  ctx = await createTestContext({ orgSlug: "acme" });
  await seedPackage({
    id: INTEGRATION,
    orgId: ctx.orgId,
    type: "integration",
    source: "local",
    homeSpaceId: ctx.defaultSpaceId,
    draftManifest: localIntegrationManifest({
      name: INTEGRATION,
      displayName: "Svc",
      description: "A service",
      auths: {
        api: {
          type: "api_key",
          authorizedUris: ["https://api.example.com/**"],
          delivery: httpHeaderDelivery({
            name: "Authorization",
            prefix: "Bearer ",
            field: "api_key",
          }),
        },
      },
    }),
  });
});

const setBlocks = async (blocks: { space: boolean; organization: boolean }) => {
  await seedSpacePackage(ctx.defaultSpaceId, INTEGRATION, { blockUserConnections: blocks.space });
  await db
    .insert(orgPackageSettings)
    .values({ orgId: ctx.orgId, packageId: INTEGRATION, blockUserConnections: blocks.organization })
    .onConflictDoUpdate({
      target: [orgPackageSettings.orgId, orgPackageSettings.packageId],
      set: { blockUserConnections: blocks.organization },
    });
};

/** The two surfaces an integration is read through, for `who`. */
async function read(who: TestContext) {
  const headers = authHeaders(who);
  const detail = await app.request(`/api/integrations/${INTEGRATION}`, { headers });
  const list = await app.request(`/api/integrations?id=${INTEGRATION}`, { headers });
  expect(detail.status).toBe(200);
  expect(list.status).toBe(200);
  return [
    (await detail.json()) as Record<string, unknown>,
    ((await list.json()) as { data: Record<string, unknown>[] }).data[0]!,
  ];
}

describe("the block in force for the caller", () => {
  it("names the organization's block for a member, whose space's own block stays false", async () => {
    await setBlocks({ space: false, organization: true });
    const member = await memberContext(ctx, "member", "viewer");
    for (const body of await read(member)) {
      expect(body).toMatchObject({
        block_user_connections: false,
        organization: { block_user_connections: true },
        user_connections_blocked: true,
        user_connections_blocked_by: "organization",
      });
    }
  });

  it("names the space's block first when both hold", async () => {
    await setBlocks({ space: true, organization: true });
    const member = await memberContext(ctx, "member", "viewer");
    for (const body of await read(member)) {
      expect(body).toMatchObject({
        block_user_connections: true,
        user_connections_blocked: true,
        user_connections_blocked_by: "space",
      });
    }
  });

  it("is lifted for the owner, who lifts both levels", async () => {
    await setBlocks({ space: true, organization: true });
    for (const body of await read(ctx)) {
      expect(body).toMatchObject({
        block_user_connections: true,
        organization: { block_user_connections: true },
        user_connections_blocked: false,
        user_connections_blocked_by: null,
      });
    }
  });

  it("is false and null where nothing blocks", async () => {
    await setBlocks({ space: false, organization: false });
    const member = await memberContext(ctx, "member", "viewer");
    for (const body of await read(member)) {
      expect(body).toMatchObject({
        user_connections_blocked: false,
        user_connections_blocked_by: null,
      });
    }
  });
});
