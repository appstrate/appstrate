// SPDX-License-Identifier: Apache-2.0

/**
 * The offer an integration homed in a team space gets with its first published version (#2586):
 * every personal space, when the organization's personal-space role lets a member author one.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { and, eq } from "drizzle-orm";
import { auditEvents, orgPackageOffers } from "@appstrate/db/schema";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import {
  authHeaders,
  createTestContext,
  memberContext,
  orgOnlyHeaders,
  type TestContext,
} from "../../helpers/auth.ts";
import { personalOf } from "../../helpers/personal-space.ts";
import { apiIntegrationManifest } from "../../helpers/integration-manifests.ts";

const app = getTestApp();

const ID = "@defaults/crm";
const SKILL = "@defaults/notes";

let ctx: TestContext;

beforeEach(async () => {
  await truncateAll();
  ctx = await createTestContext({ orgSlug: "defaults" });
});

const json = (spaceId = ctx.defaultSpaceId) =>
  authHeaders(ctx, { "X-Space-Id": spaceId, "Content-Type": "application/json" });

const manifest = (version: string) =>
  apiIntegrationManifest({
    name: ID,
    version,
    auths: { api: { type: "api_key", authorizedUris: ["https://api.example.com/**"] } },
  });

async function createIntegration(version: string, spaceId?: string) {
  const res = await app.request("/api/packages/integrations", {
    method: "POST",
    headers: json(spaceId),
    body: JSON.stringify({ manifest: manifest(version) }),
  });
  expect(res.status, await res.clone().text()).toBe(201);
}

/** Saves the draft at `version`, then publishes it through the publish route. */
async function publish(version: string) {
  const saved = await app.request(`/api/packages/integrations/${ID}`, {
    method: "PATCH",
    headers: { ...json(), "If-Match": "*" },
    body: JSON.stringify({ manifest: manifest(version) }),
  });
  expect(saved.status, await saved.clone().text()).toBe(200);
  const res = await app.request(`/api/packages/integrations/${ID}/versions`, {
    method: "POST",
    headers: json(),
  });
  expect(res.status, await res.clone().text()).toBe(201);
}

const offerRow = async (packageId = ID) =>
  (await db.select().from(orgPackageOffers).where(eq(orgPackageOffers.packageId, packageId)))[0];

const accessAudits = (packageId = ID) =>
  db
    .select()
    .from(auditEvents)
    .where(
      and(eq(auditEvents.action, "package.access_changed"), eq(auditEvents.resourceId, packageId)),
    );

describe("first publish of a team-space integration", () => {
  it("offers it to every personal space, audited as the platform's act", async () => {
    await createIntegration("1.0.0");

    expect(await offerRow()).toMatchObject({
      allPersonalSpaces: true,
      allTeamSpaces: false,
      offeredBy: null,
    });
    const audits = await accessAudits();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actorType: "system",
      actorId: null,
      spaceId: ctx.defaultSpaceId,
      before: { allPersonalSpaces: false, allTeamSpaces: false, spaceIds: [] },
      after: {
        allPersonalSpaces: true,
        allTeamSpaces: false,
        spaceIds: [],
        reason: "first_publish_default",
      },
    });

    const member = await memberContext(ctx, "member");
    const personal = await personalOf(member);
    const library = await app.request(`/api/spaces/${personal.id}/library`, {
      headers: orgOnlyHeaders(member),
    });
    expect(library.status, await library.clone().text()).toBe(200);
    const body = (await library.json()) as { packages: { integration: { id: string }[] } };
    expect(body.packages.integration.map((row) => row.id)).toContain(ID);
  });

  it("offers nothing when the personal-space role cannot author integrations", async () => {
    const res = await app.request(`/api/orgs/${ctx.orgId}/settings`, {
      method: "PATCH",
      headers: orgOnlyHeaders(ctx, { "Content-Type": "application/json" }),
      body: JSON.stringify({ personal_space_role: { preset_role: "operator" } }),
    });
    expect(res.status, await res.clone().text()).toBe(200);

    await createIntegration("1.0.0");
    expect(await offerRow()).toBeUndefined();
    expect(await accessAudits()).toHaveLength(0);
  });

  it("offers nothing for a package type outside the default", async () => {
    const res = await app.request("/api/packages/skills", {
      method: "POST",
      headers: json(),
      body: JSON.stringify({
        manifest: {
          name: SKILL,
          version: "1.0.0",
          type: "skill",
          schema_version: "0.1",
          display_name: "Notes",
          description: "Takes notes.",
        },
        content: "---\nname: notes\ndescription: Takes notes.\n---\n\nBody.",
      }),
    });
    expect(res.status, await res.clone().text()).toBe(201);
    expect(await offerRow(SKILL)).toBeUndefined();
  });

  it("offers nothing for an integration homed in a personal space", async () => {
    await createIntegration("1.0.0", (await personalOf(ctx)).id);
    expect(await offerRow()).toBeUndefined();
  });

  it("waits for the first stable version: a prerelease sets no latest", async () => {
    await createIntegration("1.0.0-rc.1");
    expect(await offerRow()).toBeUndefined();

    await publish("1.0.0");
    expect(await offerRow()).toMatchObject({ allPersonalSpaces: true, allTeamSpaces: false });
  });

  it("is never re-applied once the organization removed it", async () => {
    await createIntegration("1.0.0");
    const removed = await app.request(`/api/packages/${ID}/access`, {
      method: "PUT",
      headers: json(),
      body: JSON.stringify({ all_personal_spaces: false, all_team_spaces: false, space_ids: [] }),
    });
    expect(removed.status, await removed.clone().text()).toBe(200);
    expect(await offerRow()).toBeUndefined();

    await publish("1.0.1");
    expect(await offerRow()).toBeUndefined();
    expect(await accessAudits()).toHaveLength(2);
  });
});
