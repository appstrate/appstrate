// SPDX-License-Identifier: Apache-2.0

/**
 * The offer an integration homed in a team space gets with its first published version (#2586):
 * every personal space, when the organization's personal-space role lets a member author one.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { zipSync } from "fflate";
import { and, asc, eq } from "drizzle-orm";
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
import { seedSpace } from "../../helpers/seed.ts";
import { apiIntegrationManifest } from "../../helpers/integration-manifests.ts";
import { getLatestVersionId } from "../../../src/services/package-versions.ts";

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
    )
    .orderBy(asc(auditEvents.id));

async function putAccess(access: {
  all_personal_spaces: boolean;
  all_team_spaces: boolean;
  space_ids: string[];
}) {
  const res = await app.request(`/api/packages/${ID}/access`, {
    method: "PUT",
    headers: json(),
    body: JSON.stringify(access),
  });
  expect(res.status, await res.clone().text()).toBe(200);
}

/** Deletes the only stable version, which takes the `latest` tag with it. */
async function deleteVersion(version: string) {
  const res = await app.request(`/api/packages/integrations/${ID}/versions/${version}`, {
    method: "DELETE",
    headers: json(),
  });
  expect(res.status, await res.clone().text()).toBe(204);
}

async function libraryIntegrationIds(member: TestContext): Promise<string[]> {
  const personal = await personalOf(member);
  const res = await app.request(`/api/spaces/${personal.id}/library`, {
    headers: orgOnlyHeaders(member),
  });
  expect(res.status, await res.clone().text()).toBe(200);
  const body = (await res.json()) as { packages: { integration: { id: string }[] } };
  return body.packages.integration.map((row) => row.id);
}

describe("first publish of a team-space integration", () => {
  it("offers it to every personal space, audited as the platform's act", async () => {
    const member = await memberContext(ctx, "member");
    const personalIds = [(await personalOf(ctx)).id, (await personalOf(member)).id].sort();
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
        leftSpaceIds: [],
        enteredSpaceIds: [],
        personalSpacesEntered: personalIds.length,
      },
    });
    // As `PUT …/access` records it: one entry in each personal space the offer entered, none naming them in the home's.
    const entered = await db
      .select()
      .from(auditEvents)
      .where(and(eq(auditEvents.action, "package.space_entered"), eq(auditEvents.resourceId, ID)));
    expect(entered.map((event) => event.spaceId).sort()).toEqual(personalIds);
    for (const event of entered)
      expect(event).toMatchObject({ actorType: "system", actorId: null });

    expect(await libraryIntegrationIds(member)).toContain(ID);
  });

  it("reaches a guest's personal space and one whose role is overridden below authoring", async () => {
    const guest = await memberContext(ctx, "guest");
    const member = await memberContext(ctx, "member");
    const override = await app.request(
      `/api/orgs/${ctx.orgId}/members/${member.user.id}/personal-space-role`,
      {
        method: "PUT",
        headers: orgOnlyHeaders(ctx, { "Content-Type": "application/json" }),
        body: JSON.stringify({ preset_role: "viewer" }),
      },
    );
    expect(override.status, await override.clone().text()).toBe(200);

    await createIntegration("1.0.0");
    // The gate is the organization's default role; the offer then reaches every personal space.
    expect(await libraryIntegrationIds(guest)).toContain(ID);
    expect(await libraryIntegrationIds(member)).toContain(ID);
  });

  it("is written by the ZIP import door, with its audit", async () => {
    const form = new FormData();
    const zip = zipSync({
      "manifest.json": new TextEncoder().encode(JSON.stringify(manifest("1.0.0"))),
    });
    form.append("file", new File([new Uint8Array(zip)], "crm.afps"));
    const res = await app.request("/api/packages/import", {
      method: "POST",
      headers: authHeaders(ctx, { "X-Space-Id": ctx.defaultSpaceId }),
      body: form,
    });
    expect(res.status, await res.clone().text()).toBe(201);

    expect(await offerRow()).toMatchObject({ allPersonalSpaces: true, allTeamSpaces: false });
    const audits = await accessAudits();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actorType: "system",
      after: { reason: "first_publish_default" },
    });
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
    expect(await getLatestVersionId(ID)).not.toBeNull();
    expect(await offerRow()).toBeUndefined();
  });

  it("waits for the first stable version: a prerelease sets no latest", async () => {
    await createIntegration("1.0.0-rc.1");
    expect(await offerRow()).toBeUndefined();

    await publish("1.0.0");
    expect(await offerRow()).toMatchObject({ allPersonalSpaces: true, allTeamSpaces: false });
  });

  it("writes nothing on a later publish while a stable version stands", async () => {
    await createIntegration("1.0.0");
    await putAccess({ all_personal_spaces: false, all_team_spaces: false, space_ids: [] });
    expect(await offerRow()).toBeUndefined();

    await publish("1.0.1");
    expect(await offerRow()).toBeUndefined();
    expect(await accessAudits()).toHaveLength(2);
  });
});

describe("a republish after every stable version was deleted", () => {
  it("keeps the offer an administrator set", async () => {
    await createIntegration("1.0.0");
    await putAccess({ all_personal_spaces: false, all_team_spaces: true, space_ids: [] });
    await deleteVersion("1.0.0");

    await publish("1.0.1");
    expect(await offerRow()).toMatchObject({ allPersonalSpaces: false, allTeamSpaces: true });
    expect(await accessAudits()).toHaveLength(2);
  });

  it("writes the default again once the administrator removed every access", async () => {
    await createIntegration("1.0.0");
    await putAccess({ all_personal_spaces: false, all_team_spaces: false, space_ids: [] });
    await deleteVersion("1.0.0");

    await publish("1.0.1");
    expect(await offerRow()).toMatchObject({
      allPersonalSpaces: true,
      allTeamSpaces: false,
      offeredBy: null,
    });
    const audits = await accessAudits();
    expect(audits).toHaveLength(3);
    expect(audits[2]).toMatchObject({
      actorType: "system",
      after: { reason: "first_publish_default" },
    });
  });

  it("audits the explicit team-space placements standing beside it", async () => {
    const team = (await seedSpace({ orgId: ctx.orgId, name: "Sales" })).id;
    await createIntegration("1.0.0");
    await putAccess({ all_personal_spaces: false, all_team_spaces: false, space_ids: [team] });
    await deleteVersion("1.0.0");

    await publish("1.0.1");
    const audits = await accessAudits();
    expect(audits).toHaveLength(3);
    expect(audits[2]).toMatchObject({
      actorType: "system",
      before: { allPersonalSpaces: false, allTeamSpaces: false, spaceIds: [team] },
      after: {
        allPersonalSpaces: true,
        allTeamSpaces: false,
        spaceIds: [team],
        reason: "first_publish_default",
      },
    });
  });
});
