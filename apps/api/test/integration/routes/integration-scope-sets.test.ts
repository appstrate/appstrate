// SPDX-License-Identifier: Apache-2.0

/**
 * Scope sets: `/api/org-integrations/{scope}/{name}/.../scope-sets` (admin writes) and the
 * space-level read `/api/integrations/{packageId}/auths/{authKey}/scope-sets`.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { eq } from "drizzle-orm";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll, db } from "../../helpers/db.ts";
import {
  authHeaders,
  createTestContext,
  memberContext,
  orgOnlyHeaders,
  type TestContext,
} from "../../helpers/auth.ts";
import { seedPackage } from "../../helpers/seed.ts";
import { expectRejectedField } from "../../helpers/body-validation.ts";
import { auditEvents, integrationScopeSets, packages } from "@appstrate/db/schema";
import type { IntegrationManifest } from "@appstrate/core/integration";

const app = getTestApp();

const delivery = {
  http: { in: "header", name: "Authorization", prefix: "Bearer ", value: "{$credential.x}" },
};

const CATALOG = [
  { value: "read", label: "Read" },
  { value: "write", label: "Write" },
  { value: "admin", label: "Admin" },
];

function manifestWith(auths: Record<string, unknown>): IntegrationManifest {
  return {
    type: "integration",
    schema_version: "0.1",
    name: "@myorg/gmail",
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
    auths,
  } as unknown as IntegrationManifest;
}

const oauthAuth = (catalog: typeof CATALOG | undefined) => ({
  type: "oauth2",
  authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
  token_endpoint: "https://oauth2.googleapis.com/token",
  required_scopes: ["read"],
  ...(catalog ? { scope_catalog: catalog } : {}),
  authorized_uris: ["https://www.googleapis.com/**"],
  delivery,
});

const ORG_BASE = "/api/org-integrations/@myorg/gmail";
const SPACE_BASE = "/api/integrations/@myorg/gmail";

interface ScopeSetBody {
  id: string;
  auth_key: string;
  name: string;
  description: string | null;
  scopes: string[];
  unknown_scopes: string[];
}

describe("scope sets", () => {
  let ctx: TestContext;
  let json: Record<string, string>;

  async function seedGmail(manifest: IntegrationManifest) {
    await seedPackage({
      id: manifest.name,
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: manifest,
    });
  }

  const create = (body: unknown, auth = "google", headers = json) =>
    app.request(`${ORG_BASE}/auths/${auth}/scope-sets`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "myorg" });
    json = orgOnlyHeaders(ctx, { "Content-Type": "application/json" });
    await seedGmail(
      manifestWith({
        google: oauthAuth(CATALOG),
        nocatalog: oauthAuth(undefined),
        key: {
          type: "api_key",
          credentials: {
            schema: { type: "object", properties: { x: { type: "string" } }, required: ["x"] },
          },
          authorized_uris: ["https://api.example.com/**"],
          delivery,
        },
      }),
    );
  });

  it("creates, lists, patches and deletes a set, auditing each write", async () => {
    const created = await create({
      name: "  Lecture seule ",
      description: "Pour les analystes",
      scopes: ["read"],
    });
    expect(created.status).toBe(201);
    const set = (await created.json()) as ScopeSetBody;
    expect(set).toMatchObject({
      auth_key: "google",
      name: "Lecture seule",
      description: "Pour les analystes",
      scopes: ["read"],
      unknown_scopes: [],
    });

    const listed = await app.request(`${ORG_BASE}/auths/google/scope-sets`, {
      headers: orgOnlyHeaders(ctx),
    });
    expect(listed.status).toBe(200);
    const list = (await listed.json()) as {
      object: string;
      data: ScopeSetBody[];
      hasMore: boolean;
    };
    expect(list.object).toBe("list");
    expect(list.data.map((s) => s.id)).toEqual([set.id]);

    const patched = await app.request(`${ORG_BASE}/scope-sets/${set.id}`, {
      method: "PATCH",
      headers: json,
      body: JSON.stringify({ scopes: ["read", "write"], description: null }),
    });
    expect(patched.status).toBe(200);
    expect(await patched.json()).toMatchObject({
      name: "Lecture seule",
      description: null,
      scopes: ["read", "write"],
    });

    const deleted = await app.request(`${ORG_BASE}/scope-sets/${set.id}`, {
      method: "DELETE",
      headers: orgOnlyHeaders(ctx),
    });
    expect(deleted.status).toBe(204);
    expect(await db.select().from(integrationScopeSets)).toHaveLength(0);

    const actions = (await db.select().from(auditEvents)).map((e) => e.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        "integration.scope_set.created",
        "integration.scope_set.updated",
        "integration.scope_set.deleted",
      ]),
    );
  });

  it("refuses a scope outside the catalog and duplicate scopes (400)", async () => {
    const outside = await create({ name: "Bad", scopes: ["read", "delete"] });
    await expectRejectedField(outside, "scopes");
    const duplicated = await create({ name: "Dup", scopes: ["read", "read"] });
    expect(duplicated.status).toBe(400);
    const patched = await create({ name: "Ok", scopes: ["read"] });
    const { id } = (await patched.json()) as ScopeSetBody;
    const widened = await app.request(`${ORG_BASE}/scope-sets/${id}`, {
      method: "PATCH",
      headers: json,
      body: JSON.stringify({ scopes: ["nope"] }),
    });
    await expectRejectedField(widened, "scopes");
    expect(await db.select().from(integrationScopeSets)).toHaveLength(1);
  });

  it("refuses a non-oauth2 auth and an auth without a catalog (400)", async () => {
    expect((await create({ name: "A", scopes: ["read"] }, "key")).status).toBe(400);
    expect((await create({ name: "A", scopes: ["read"] }, "nocatalog")).status).toBe(400);
    expect((await create({ name: "A", scopes: ["read"] }, "unknown")).status).toBe(404);
  });

  it("refuses a duplicate name (409)", async () => {
    expect((await create({ name: "Same", scopes: ["read"] })).status).toBe(201);
    const dup = await create({ name: "Same", scopes: ["write"] });
    expect(dup.status).toBe(409);
    expect(((await dup.json()) as { code: string }).code).toBe("scope_set_name_taken");

    const other = await create({ name: "Other", scopes: ["read"] });
    const { id } = (await other.json()) as ScopeSetBody;
    const renamed = await app.request(`${ORG_BASE}/scope-sets/${id}`, {
      method: "PATCH",
      headers: json,
      body: JSON.stringify({ name: "Same" }),
    });
    expect(renamed.status).toBe(409);
  });

  it("accepts the 50th set of an auth and refuses the 51st (409)", async () => {
    await db.insert(integrationScopeSets).values(
      Array.from({ length: 49 }, (_, i) => ({
        orgId: ctx.orgId,
        packageId: "@myorg/gmail",
        authKey: "google",
        name: `bulk-${i}`,
        scopes: ["read"],
      })),
    );
    expect((await create({ name: "Fiftieth", scopes: ["read"] })).status).toBe(201);
    const over = await create({ name: "Over", scopes: ["read"] });
    expect(over.status).toBe(409);
    expect(((await over.json()) as { code: string }).code).toBe("scope_sets_limit");
  });

  it("keeps org routes behind org-integrations:configure but lets a space member read", async () => {
    const created = await create({ name: "Shared", scopes: ["read"] });
    const { id } = (await created.json()) as ScopeSetBody;

    const member = await memberContext(ctx, "member", "viewer");
    const orgHeaders = orgOnlyHeaders(member, { "Content-Type": "application/json" });
    const denied = [
      await app.request(`${ORG_BASE}/auths/google/scope-sets`, { headers: orgHeaders }),
      await create({ name: "X", scopes: ["read"] }, "google", orgHeaders),
      await app.request(`${ORG_BASE}/scope-sets/${id}`, {
        method: "PATCH",
        headers: orgHeaders,
        body: JSON.stringify({ name: "Y" }),
      }),
      await app.request(`${ORG_BASE}/scope-sets/${id}`, { method: "DELETE", headers: orgHeaders }),
    ];
    expect(denied.map((r) => r.status)).toEqual([403, 403, 403, 403]);

    const read = await app.request(`${SPACE_BASE}/auths/google/scope-sets`, {
      headers: authHeaders(member),
    });
    expect(read.status).toBe(200);
    expect(((await read.json()) as { data: ScopeSetBody[] }).data.map((s) => s.name)).toEqual([
      "Shared",
    ]);
  });

  it("does not let another organization read or alter a set (404)", async () => {
    const created = await create({ name: "Mine", scopes: ["read"] });
    const { id } = (await created.json()) as ScopeSetBody;

    const other = await createTestContext({ orgSlug: "otherorg" });
    const otherJson = orgOnlyHeaders(other, { "Content-Type": "application/json" });
    const otherList = await app.request(`${ORG_BASE}/auths/google/scope-sets`, {
      headers: orgOnlyHeaders(other),
    });
    expect(otherList.status).toBe(404);
    const otherPatch = await app.request(`${ORG_BASE}/scope-sets/${id}`, {
      method: "PATCH",
      headers: otherJson,
      body: JSON.stringify({ name: "Stolen" }),
    });
    expect(otherPatch.status).toBe(404);
    const otherDelete = await app.request(`${ORG_BASE}/scope-sets/${id}`, {
      method: "DELETE",
      headers: orgOnlyHeaders(other),
    });
    expect(otherDelete.status).toBe(404);
    const otherSpace = await app.request(`${SPACE_BASE}/auths/google/scope-sets`, {
      headers: authHeaders(other),
    });
    expect(otherSpace.status).toBe(404);

    const [row] = await db.select().from(integrationScopeSets);
    expect(row?.name).toBe("Mine");
  });

  it("reports unknown_scopes once the catalog loses a scope", async () => {
    const created = await create({ name: "Wide", scopes: ["read", "admin"] });
    expect(created.status).toBe(201);

    await db
      .update(packages)
      .set({
        draftManifest: manifestWith({
          google: oauthAuth(CATALOG.filter((s) => s.value !== "admin")),
        }),
      })
      .where(eq(packages.id, "@myorg/gmail"));

    const res = await app.request(`${SPACE_BASE}/auths/google/scope-sets`, {
      headers: authHeaders(ctx),
    });
    expect(res.status).toBe(200);
    const [set] = ((await res.json()) as { data: ScopeSetBody[] }).data;
    expect(set).toMatchObject({ scopes: ["read", "admin"], unknown_scopes: ["admin"] });
  });

  describe("after the catalog loses a scope", () => {
    let id: string;

    beforeEach(async () => {
      id = (
        (await (await create({ name: "Wide", scopes: ["read", "admin"] })).json()) as ScopeSetBody
      ).id;
      await db
        .update(packages)
        .set({
          draftManifest: manifestWith({
            google: oauthAuth(CATALOG.filter((s) => s.value !== "admin")),
          }),
        })
        .where(eq(packages.id, "@myorg/gmail"));
    });

    const patch = (body: unknown) =>
      app.request(`${ORG_BASE}/scope-sets/${id}`, {
        method: "PATCH",
        headers: json,
        body: JSON.stringify(body),
      });

    it("renames the set and keeps reporting the unknown scope", async () => {
      const res = await patch({ name: "Renamed" });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        name: "Renamed",
        scopes: ["read", "admin"],
        unknown_scopes: ["admin"],
      });
    });

    it("refuses a patch whose scopes name the unknown scope (400)", async () => {
      await expectRejectedField(await patch({ scopes: ["read", "admin"] }), "scopes");
    });
  });
});
