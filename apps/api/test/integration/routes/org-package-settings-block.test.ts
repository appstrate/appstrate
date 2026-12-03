// SPDX-License-Identifier: Apache-2.0

/**
 * `block_user_connections` is effective when the ORGANIZATION blocks
 * (`org_package_settings`) or the space does: a space adds the restriction and
 * never lifts the organization's (`services/package-settings.ts`).
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { eq } from "drizzle-orm";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll, db } from "../../helpers/db.ts";
import {
  createTestContext,
  authHeaders,
  createTestUser,
  addOrgMember,
  type TestContext,
} from "../../helpers/auth.ts";
import { seedOrgPackageSettings, seedPackage } from "../../helpers/seed.ts";
import { integrationConnections, spacePackages } from "@appstrate/db/schema";
import {
  localIntegrationManifest,
  httpHeaderDelivery,
} from "../../helpers/integration-manifests.ts";

const app = getTestApp();

const INTEGRATION_ID = "@blockorg/gmail";

describe("block_user_connections inherited from the organization", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "blockorg" });
    await seedPackage({
      id: INTEGRATION_ID,
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      homeSpaceId: ctx.defaultSpaceId,
      draftManifest: localIntegrationManifest({
        name: INTEGRATION_ID,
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
      .values({ enabled: true, spaceId: ctx.defaultSpaceId, packageId: INTEGRATION_ID });
  });

  async function memberConnect(): Promise<Response> {
    const member = await createTestUser({ email: "member@blockorg.test" });
    await addOrgMember(ctx.orgId, member.id, "member");
    return app.request(`/api/integrations/${INTEGRATION_ID}/auths/api/connect/fields`, {
      method: "POST",
      headers: {
        Cookie: member.cookie,
        "X-Org-Id": ctx.orgId,
        "X-Space-Id": ctx.defaultSpaceId,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ credentials: { api_key: "AKIA-SECRET" } }),
    });
  }

  async function detail() {
    const res = await app.request(`/api/integrations/${INTEGRATION_ID}`, {
      headers: authHeaders(ctx),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as { block_user_connections: boolean };
  }

  it("refuses a member's new connection in a space whose own row does not block", async () => {
    await seedOrgPackageSettings(ctx.orgId, INTEGRATION_ID, { blockUserConnections: true });

    const res = await memberConnect();

    expect(res.status).toBe(403);
    expect(((await res.json()) as { code?: string }).code).toBe("connection_blocked_by_admin");
    expect(await db.select().from(integrationConnections)).toHaveLength(0);
    expect((await detail()).block_user_connections).toBe(true);
  });

  it("a space cannot lift the organization's block", async () => {
    await seedOrgPackageSettings(ctx.orgId, INTEGRATION_ID, { blockUserConnections: true });

    const res = await app.request(`/api/integrations/${INTEGRATION_ID}/settings`, {
      method: "PATCH",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ block_user_connections: false }),
    });

    expect(res.status).toBe(200);
    expect(((await res.json()) as { block_user_connections: boolean }).block_user_connections).toBe(
      true,
    );
    const [row] = await db
      .select({ blocked: spacePackages.blockUserConnections })
      .from(spacePackages)
      .where(eq(spacePackages.packageId, INTEGRATION_ID));
    expect(row?.blocked).toBe(false);
    expect((await memberConnect()).status).toBe(403);
  });

  it("lets the member connect when neither level blocks", async () => {
    await seedOrgPackageSettings(ctx.orgId, INTEGRATION_ID, { blockUserConnections: false });

    expect((await memberConnect()).status).toBe(200);
    expect((await detail()).block_user_connections).toBe(false);
  });
});
