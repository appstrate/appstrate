// SPDX-License-Identifier: Apache-2.0

/**
 * Adoption of a platform ("system") OAuth client (issue #2505). A `SYSTEM_INTEGRATIONS`
 * entry only OFFERS clients; an administrator adopts one at the org or space tier through
 * `POST .../oauth-clients {system_client_ref}`, which writes a credential-less row. The
 * credentials are the registry's, resolved at use and never stored nor returned.
 *
 *   1. happy path, both tiers: row shape, default, connectable, offer still listed
 *   2. strict union body
 *   3. one adoption per (tier, client); promote refused when the org already adopted it
 *   4. secret hygiene: response, listing, audit
 *   5. `resolveIntegrationClientById` truth table
 *   6. a platform client removed from the env after adoption (dangling)
 *   7. PATCH refused, DELETE removes pinned connections
 *   8. an env-named integration with no row is inactive; an `on_by_default` offer activates it
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { and, eq } from "drizzle-orm";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import {
  authHeaders,
  createTestContext,
  orgOnlyHeaders,
  type TestContext,
} from "../../helpers/auth.ts";
import { seedOrgOffer, seedPackage, seedSpace, spaceClientChoice } from "../../helpers/seed.ts";
import { expectProblem } from "../../helpers/assertions.ts";
import { auditEvents, integrationConnections, integrationOauthClients } from "@appstrate/db/schema";
import type { IntegrationManifest } from "@appstrate/core/integration";
import {
  initSystemIntegrations,
  __resetSystemIntegrationsForTest,
} from "../../../src/services/integration-client-registry.ts";
import {
  isIntegrationActive,
  resolveIntegrationClientById,
} from "../../../src/services/integration-connections.ts";

const app = getTestApp();

const GMAIL = "@myorg/gmail";
const DRIVE = "@myorg/drive";
const SYS = "gmail-sys";
const SYS_2 = "gmail-drive-sys";
const SYS_OTHER_AUTH = "other-sys";
const SYS_DRIVE = "drive-sys";
const REAL_CLIENT_ID = "real-platform-client-id.apps.googleusercontent.com";
const REAL_SECRET = "real-platform-secret-xyz";

const delivery = {
  http: { in: "header", name: "Authorization", prefix: "Bearer ", value: "{$credential.x}" },
};

function oauthAuth() {
  return {
    type: "oauth2",
    authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
    token_endpoint: "https://oauth2.googleapis.com/token",
    required_scopes: ["openid", "email"],
    authorized_uris: ["https://www.googleapis.com/**"],
    delivery,
  };
}

function manifestOf(name: string): IntegrationManifest {
  return {
    type: "integration",
    schema_version: "0.1",
    name,
    version: "0.1.0",
    display_name: name,
    description: "Integration",
    source: {
      kind: "local",
      server: {
        type: "node",
        entry_point: "server/index.js",
        mcp_config: { command: "node", args: ["server/index.js"] },
      },
    },
    auths: { google: oauthAuth(), other: oauthAuth() },
  } as unknown as IntegrationManifest;
}

function registerPlatformClients(): void {
  initSystemIntegrations([
    {
      id: GMAIL,
      clients: [
        { id: SYS, auth_key: "google", client_id: REAL_CLIENT_ID, client_secret: REAL_SECRET },
        { id: SYS_2, auth_key: "google", client_id: "second-real-id", client_secret: "second-sec" },
        {
          id: SYS_OTHER_AUTH,
          auth_key: "other",
          client_id: "other-real-id",
          client_secret: "other-sec",
        },
      ],
    },
    {
      id: DRIVE,
      clients: [
        { id: SYS_DRIVE, auth_key: "google", client_id: "drive-real", client_secret: "drive-sec" },
      ],
    },
  ]);
}

interface Descriptor {
  client_ref: string;
  source: string;
  client_id: string;
  system_client_ref: string | null;
  available: boolean;
}

describe("platform OAuth client adoption", () => {
  let ctx: TestContext;
  let json: Record<string, string>;
  let spaceJson: Record<string, string>;

  const ORG = (pkg = GMAIL) => `/api/org-integrations/${pkg}`;
  const SPACE = (pkg = GMAIL) => `/api/integrations/${pkg}`;

  beforeEach(async () => {
    await truncateAll();
    __resetSystemIntegrationsForTest();
    ctx = await createTestContext({ orgSlug: "myorg" });
    json = orgOnlyHeaders(ctx, { "Content-Type": "application/json" });
    spaceJson = authHeaders(ctx, { "Content-Type": "application/json" });
    for (const id of [GMAIL, DRIVE]) {
      await seedPackage({
        id,
        orgId: ctx.orgId,
        type: "integration",
        source: "local",
        draftManifest: manifestOf(id),
      });
    }
    registerPlatformClients();
  });

  afterEach(() => __resetSystemIntegrationsForTest());

  const adoptAt = (tier: "org" | "space", ref: unknown, pkg = GMAIL, authKey = "google") =>
    app.request(`${tier === "org" ? ORG(pkg) : SPACE(pkg)}/auths/${authKey}/oauth-clients`, {
      method: "POST",
      headers: tier === "org" ? json : spaceJson,
      body: JSON.stringify(typeof ref === "string" ? { system_client_ref: ref } : ref),
    });

  async function adopt(tier: "org" | "space", ref = SYS): Promise<string> {
    const res = await adoptAt(tier, ref);
    expect(res.status, await res.clone().text()).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }

  async function listEnvelope(tier: "org" | "space") {
    const res = await app.request(`${tier === "org" ? ORG() : SPACE()}/auths/google/clients`, {
      headers: tier === "org" ? orgOnlyHeaders(ctx) : authHeaders(ctx),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as {
      data: Descriptor[];
      default: { client_ref: string; inherited: boolean } | null;
    };
  }

  async function list(tier: "org" | "space"): Promise<Descriptor[]> {
    return (await listEnvelope(tier)).data;
  }

  const connectStart = () =>
    app.request(`${SPACE()}/auths/google/connect/oauth2`, {
      method: "POST",
      headers: spaceJson,
      body: "{}",
    });

  async function rowOf(id: string) {
    const [row] = await db
      .select()
      .from(integrationOauthClients)
      .where(eq(integrationOauthClients.id, id));
    return row;
  }

  describe("1. happy path", () => {
    it.each([{ tier: "space" as const }, { tier: "org" as const }])(
      "adopts at the $tier tier: credential-less default row, connectable",
      async ({ tier }) => {
        const res = await adoptAt(tier, SYS);
        expect(res.status).toBe(201);
        const body = (await res.json()) as { id: string; system_client_ref: string | null };
        expect(body.system_client_ref).toBe(SYS);

        const row = await rowOf(body.id);
        expect(row).toMatchObject({
          orgId: ctx.orgId,
          spaceId: tier === "org" ? null : ctx.defaultSpaceId,
          integrationId: GMAIL,
          authKey: "google",
          systemClientRef: SYS,
          clientId: null,
          clientSecretEncrypted: "",
          // An org row carries the org default flag; a space's default is its own choice row.
          isDefault: tier === "org",
        });
        if (tier === "space") {
          expect(await spaceClientChoice(ctx.defaultSpaceId, GMAIL, "google")).toBe(body.id);
        }

        const listed = await listEnvelope("space");
        expect(listed.data).toEqual([
          expect.objectContaining({
            client_ref: body.id,
            source: tier,
            system_client_ref: SYS,
            available: true,
          }),
        ]);
        expect(listed.default).toEqual({ client_ref: body.id, inherited: tier === "org" });

        // Connectable with the PLATFORM credentials.
        const start = await connectStart();
        expect(start.status).toBe(200);
        const { auth_url } = (await start.json()) as { auth_url: string };
        expect(new URL(auth_url).searchParams.get("client_id")).toBe(REAL_CLIENT_ID);

        // The detail still offers the platform client after it is adopted.
        const detail = await app.request(SPACE(), { headers: authHeaders(ctx) });
        const auths = (
          (await detail.json()) as {
            auths: Array<{
              auth_key: string;
              has_oauth_client: boolean;
              system_clients: unknown[];
            }>;
          }
        ).auths;
        const google = auths.find((a) => a.auth_key === "google")!;
        expect(google.has_oauth_client).toBe(true);
        expect(google.system_clients).toEqual([
          expect.objectContaining({ system_client_ref: SYS }),
          expect.objectContaining({ system_client_ref: SYS_2 }),
        ]);
      },
    );

    it("a second adoption in the same tier is not the default", async () => {
      const first = await adopt("org", SYS);
      const second = await adopt("org", SYS_2);
      expect((await rowOf(first))!.isDefault).toBe(true);
      expect((await rowOf(second))!.isDefault).toBe(false);
    });

    it("a second adoption in a space does not replace the space's choice", async () => {
      const first = await adopt("space", SYS);
      await adopt("space", SYS_2);
      expect(await spaceClientChoice(ctx.defaultSpaceId, GMAIL, "google")).toBe(first);
    });
  });

  describe("2. strict union body", () => {
    it.each([
      [
        "mixed adoption + own credentials",
        { system_client_ref: SYS, client_id: "x", client_secret: "y" },
      ],
      ["adoption + client_secret", { system_client_ref: SYS, client_secret: "y" }],
      ["adoption + client_id", { system_client_ref: SYS, client_id: "x" }],
      ["a ref outside the id charset", { system_client_ref: "has space" }],
      ["empty object", {}],
    ])("refuses %s with 400", async (_label, body) => {
      const res = await adoptAt("space", body);
      await expectProblem(res, 400, { code: "validation_failed" });
      expect(await db.select().from(integrationOauthClients)).toHaveLength(0);
    });

    it("refuses an unknown ref, blaming system_client_ref", async () => {
      await expectProblem(await adoptAt("space", "nope"), 400, {
        code: "invalid_request",
        param: "system_client_ref",
      });
    });

    it("refuses a ref declared for another auth key of the same integration", async () => {
      await expectProblem(await adoptAt("space", SYS_OTHER_AUTH), 400, {
        code: "invalid_request",
        param: "system_client_ref",
      });
    });

    it("refuses a ref declared for another integration", async () => {
      await expectProblem(await adoptAt("space", SYS_DRIVE), 400, {
        code: "invalid_request",
        param: "system_client_ref",
      });
    });
  });

  describe("3. one adoption per tier", () => {
    it("refuses a duplicate at the same tier with 409 system_client_already_adopted", async () => {
      for (const tier of ["space", "org"] as const) {
        await adopt(tier);
        await expectProblem(await adoptAt(tier, SYS), 409, {
          code: "system_client_already_adopted",
        });
      }
    });

    it("lets the space AND the org each adopt the same client", async () => {
      const spaceRow = await adopt("space");
      const orgRow = await adopt("org");
      expect(spaceRow).not.toBe(orgRow);
    });

    it("refuses promoting the space adoption once the org adopted the client", async () => {
      const spaceRow = await adopt("space");
      await adopt("org");
      const res = await app.request(`${SPACE()}/oauth-clients/${spaceRow}/promote`, {
        method: "POST",
        headers: authHeaders(ctx),
      });
      await expectProblem(res, 409, { code: "system_client_already_adopted" });
      expect((await rowOf(spaceRow))!.spaceId).toBe(ctx.defaultSpaceId);
    });
  });

  describe("3b. promoting a space adoption", () => {
    it("moves it to the org keeping its id and ref, as the org default when the org had none", async () => {
      const spaceRow = await adopt("space");
      const res = await app.request(`${SPACE()}/oauth-clients/${spaceRow}/promote`, {
        method: "POST",
        headers: authHeaders(ctx),
      });
      expect(res.status, await res.clone().text()).toBe(200);
      expect(await rowOf(spaceRow)).toMatchObject({
        id: spaceRow,
        spaceId: null,
        orgId: ctx.orgId,
        systemClientRef: SYS,
        clientId: null,
        isDefault: true,
      });
      expect(await list("org")).toEqual([
        expect.objectContaining({ client_ref: spaceRow, source: "org", system_client_ref: SYS }),
      ]);
    });
  });

  describe("4. secret hygiene", () => {
    it("never carries the platform client_id or secret in the response, listing or audit", async () => {
      const res = await adoptAt("space", SYS);
      const created = await res.text();
      expect(res.status).toBe(201);
      const listing = JSON.stringify(await list("space"));
      // The wire names the adopted client by a fingerprint of its own field, never by `client_id`.
      expect(await list("space")).toEqual([
        expect.objectContaining({
          client_id: null,
          client_id_fingerprint: expect.stringMatching(/^sys_[0-9a-f]{16}$/),
        }),
      ]);
      const orgRes = await adoptAt("org", SYS);
      const orgCreated = await orgRes.text();
      const audits = JSON.stringify(
        await db.select().from(auditEvents).where(eq(auditEvents.orgId, ctx.orgId)),
      );
      expect(audits).toContain("integration.oauth_client.created");
      for (const text of [created, listing, orgCreated, audits]) {
        expect(text).not.toContain(REAL_CLIENT_ID);
        expect(text).not.toContain(REAL_SECRET);
      }
      // The audit names the adopted client by ref, with no client_id of its own.
      const [audit] = await db
        .select()
        .from(auditEvents)
        .where(
          and(
            eq(auditEvents.orgId, ctx.orgId),
            eq(auditEvents.action, "integration.oauth_client.created"),
          ),
        );
      expect(audit?.after).toMatchObject({ systemClientRef: SYS, clientId: null });
    });
  });

  describe("5. resolveIntegrationClientById truth table", () => {
    type Where = "in-space" | "org-tier" | "other-space" | "other-org";
    type Declared = "declared" | "removed";
    type Match = "matching" | "different-auth";

    const rows: Array<{ where: Where; declared: Declared; match: Match }> = [];
    for (const where of ["in-space", "org-tier", "other-space", "other-org"] as const) {
      for (const declared of ["declared", "removed"] as const) {
        for (const match of ["matching", "different-auth"] as const) {
          rows.push({ where, declared, match });
        }
      }
    }

    it.each(rows)("$where × $declared × $match", async ({ where, declared, match }) => {
      const otherSpace = await seedSpace({ orgId: ctx.orgId, name: "Elsewhere" });
      const otherOrg = await createTestContext({ orgSlug: "otherorg" });
      const owner = {
        "in-space": { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
        "org-tier": { orgId: ctx.orgId, spaceId: null },
        "other-space": { orgId: ctx.orgId, spaceId: otherSpace.id },
        "other-org": { orgId: otherOrg.orgId, spaceId: null },
      }[where];
      // The row says `google`; the platform client it names serves `google` or `other`.
      const ref = match === "matching" ? SYS : SYS_OTHER_AUTH;
      const [row] = await db
        .insert(integrationOauthClients)
        .values({
          ...owner,
          integrationId: GMAIL,
          authKey: "google",
          systemClientRef: ref,
          clientId: null,
          clientSecretEncrypted: "",
          isDefault: true,
        })
        .returning({ id: integrationOauthClients.id });
      if (declared === "removed") __resetSystemIntegrationsForTest();

      const resolved = await resolveIntegrationClientById(
        row!.id,
        { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
        GMAIL,
        "google",
        undefined,
      );

      const resolves =
        (where === "in-space" || where === "org-tier") &&
        declared === "declared" &&
        match === "matching";
      if (resolves) {
        expect(resolved).toMatchObject({ clientId: REAL_CLIENT_ID, clientSecret: REAL_SECRET });
      } else {
        expect(resolved).toBeNull();
      }
    });

    it("a bare platform client id resolves to nothing", async () => {
      expect(
        await resolveIntegrationClientById(
          SYS,
          { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
          GMAIL,
          "google",
          undefined,
        ),
      ).toBeNull();
    });

    it("the listed client_ref of an adoption is the row UUID, not the platform id", async () => {
      const id = await adopt("org");
      const [listed] = await list("space");
      expect(listed!.client_ref).toBe(id);
      expect(listed!.client_ref).not.toBe(SYS);
    });
  });

  describe("6. dangling adoption (platform client removed from the env)", () => {
    it("is listed unavailable, refuses connect, update and set-default, and can be deleted", async () => {
      const id = await adopt("space");
      __resetSystemIntegrationsForTest();

      expect(await list("space")).toEqual([
        expect.objectContaining({
          client_ref: id,
          available: false,
          client_id: null,
          client_id_fingerprint: null,
        }),
      ]);

      await expectProblem(await connectStart(), 409, { code: "system_client_unavailable" });

      const patch = await app.request(`${SPACE()}/oauth-clients/${id}`, {
        method: "PATCH",
        headers: spaceJson,
        body: JSON.stringify({ redirect_uri: "https://example.test/cb" }),
      });
      await expectProblem(patch, 400, { code: "invalid_request" });

      const setDefault = await app.request(`${SPACE()}/auths/google/default-client`, {
        method: "PUT",
        headers: spaceJson,
        body: JSON.stringify({ client_ref: id }),
      });
      await expectProblem(setDefault, 409, { code: "system_client_unavailable" });

      const del = await app.request(`${SPACE()}/oauth-clients/${id}`, {
        method: "DELETE",
        headers: authHeaders(ctx),
      });
      expect(del.status).toBe(204);
      expect(await rowOf(id)).toBeUndefined();
    });
  });

  describe("7. PATCH and DELETE of an adopted client", () => {
    it("refuses PATCH of an adopted client at both tiers", async () => {
      const spaceRow = await adopt("space");
      const orgRow = await adopt("org");
      const bySpace = await app.request(`${SPACE()}/oauth-clients/${spaceRow}`, {
        method: "PATCH",
        headers: spaceJson,
        body: JSON.stringify({
          client_secret: "x",
          token_endpoint_auth_method: "client_secret_post",
        }),
      });
      await expectProblem(bySpace, 400, { code: "invalid_request" });
      const byOrg = await app.request(`${ORG()}/oauth-clients/${orgRow}`, {
        method: "PATCH",
        headers: json,
        body: JSON.stringify({ redirect_uri: "https://example.test/cb" }),
      });
      await expectProblem(byOrg, 400, { code: "invalid_request" });
      expect((await rowOf(spaceRow))!.redirectUri).toBeNull();
    });

    it("DELETE removes the connections pinned to the adoption", async () => {
      const id = await adopt("space");
      await db.insert(integrationConnections).values({
        integrationId: GMAIL,
        authKey: "google",
        accountId: "a@x.test",
        label: "Connexion 1",
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        credentialsEncrypted: "enc",
        clientRef: id,
      });
      const del = await app.request(`${SPACE()}/oauth-clients/${id}`, {
        method: "DELETE",
        headers: authHeaders(ctx),
      });
      expect(del.status).toBe(204);
      expect(await rowOf(id)).toBeUndefined();
      expect(
        await db
          .select()
          .from(integrationConnections)
          .where(eq(integrationConnections.clientRef, id)),
      ).toHaveLength(0);
      const [audit] = await db
        .select()
        .from(auditEvents)
        .where(
          and(
            eq(auditEvents.orgId, ctx.orgId),
            eq(auditEvents.action, "integration.oauth_client.deleted"),
          ),
        );
      expect(audit?.after).toMatchObject({ deletedConnections: 1 });
    });
  });

  describe("8. an env-named integration is not active by being named", () => {
    it("is inactive without a row, and an on_by_default offer activates it", async () => {
      expect(await isIntegrationActive(GMAIL, ctx.defaultSpaceId)).toBe(false);
      await seedOrgOffer(ctx.orgId, GMAIL, "on_by_default");
      expect(await isIntegrationActive(GMAIL, ctx.defaultSpaceId)).toBe(true);
    });

    it("adopting a client does not activate the integration", async () => {
      await adopt("org");
      expect(await isIntegrationActive(GMAIL, ctx.defaultSpaceId)).toBe(false);
    });
  });
});
