// SPDX-License-Identifier: Apache-2.0

/**
 * Adoption of a platform ("system") OAuth client (issue #2505). A `SYSTEM_INTEGRATIONS`
 * entry only OFFERS clients; an administrator adopts one (reaching the integration's home alone, or
 * the whole organization when `access` says so) through `POST .../oauth-clients
 * {system_client_ref}`, which writes a credential-less row, once per organization. The
 * credentials are the registry's, resolved at use and never stored nor returned.
 *
 *   1. happy path, both reaches: row shape, default, connectable, offer still listed
 *   2. strict union body
 *   3. one adoption per (organization, client), whatever its reach
 *   4. secret hygiene: response, listing, audit
 *   5. `resolveIntegrationClientById` truth table
 *   6. a platform client removed from the env after adoption (dangling)
 *   7. PATCH refused, DELETE removes pinned connections
 *   8. an env-named integration with no row is inactive; an offer reaching the space activates it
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
import {
  seedOAuthClient,
  seedOrgOffer,
  seedPackage,
  seedSpace,
  seedSpacePackage,
  spaceClientChoice,
} from "../../helpers/seed.ts";
import { expectProblem } from "../../helpers/assertions.ts";
import {
  auditEvents,
  integrationConnections,
  integrationOauthClientSpaces,
  integrationOauthClients,
} from "@appstrate/db/schema";
import type { IntegrationManifest } from "@appstrate/core/integration";
import {
  initSystemIntegrations,
  __resetSystemIntegrationsForTest,
} from "../../../src/services/integration-client-registry.ts";
import { isIntegrationActive } from "../../../src/services/integration-connections.ts";
import { resolveIntegrationClientById } from "../../../src/services/oauth-clients.ts";

const app = getTestApp();

const GMAIL = "@myorg/gmail";
const DRIVE = "@myorg/drive";
const SYS = "gmail-sys";
const SYS_2 = "gmail-drive-sys";
const SYS_OTHER_AUTH = "other-sys";
const SYS_DRIVE = "drive-sys";
const REAL_CLIENT_ID = "real-platform-client-id.apps.googleusercontent.com";
const REAL_SECRET = "real-platform-secret-xyz";

/** What an adoption reaches: its integration's home alone, or every space (both axes). */
type Reach = "home" | "everywhere";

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
  all_personal_spaces: boolean;
  all_team_spaces: boolean;
  client_id: string;
  system_client_ref: string | null;
  available: boolean;
}

describe("platform OAuth client adoption", () => {
  let ctx: TestContext;
  let spaceJson: Record<string, string>;

  const ORG = (pkg = GMAIL) => `/api/org-integrations/${pkg}`;
  const SPACE = (pkg = GMAIL) => `/api/integrations/${pkg}`;

  beforeEach(async () => {
    await truncateAll();
    __resetSystemIntegrationsForTest();
    ctx = await createTestContext({ orgSlug: "myorg" });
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

  /**
   * "home": adopted with the default access, the integration's home (the default space) alone.
   * "everywhere": adopted with both axes, reaching every space of the organization.
   */
  const adoptAt = (reach: Reach, ref: unknown, pkg = GMAIL, authKey = "google") =>
    app.request(`${SPACE(pkg)}/auths/${authKey}/oauth-clients`, {
      method: "POST",
      headers: spaceJson,
      body: JSON.stringify({
        ...(typeof ref === "string" ? { system_client_ref: ref } : (ref as object)),
        ...(reach === "everywhere"
          ? { access: { all_personal_spaces: true, all_team_spaces: true, space_ids: [] } }
          : {}),
      }),
    });

  async function adopt(reach: Reach, ref = SYS): Promise<string> {
    const res = await adoptAt(reach, ref);
    expect(res.status, await res.clone().text()).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }

  async function listEnvelope(level: "org" | "space") {
    const res = await app.request(`${level === "org" ? ORG() : SPACE()}/auths/google/clients`, {
      headers: level === "org" ? orgOnlyHeaders(ctx) : authHeaders(ctx),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as {
      data: Descriptor[];
      default: { client_ref: string; inherited: boolean } | null;
    };
  }

  async function list(level: "org" | "space"): Promise<Descriptor[]> {
    return (await listEnvelope(level)).data;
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
    it.each([{ reach: "home" as const }, { reach: "everywhere" as const }])(
      "adopts reaching $reach: credential-less default row, connectable",
      async ({ reach }) => {
        const everywhere = reach === "everywhere";
        const res = await adoptAt(reach, SYS);
        expect(res.status).toBe(201);
        const body = (await res.json()) as { id: string; system_client_ref: string | null };
        expect(body.system_client_ref).toBe(SYS);

        const row = await rowOf(body.id);
        expect(row).toMatchObject({
          orgId: ctx.orgId,
          allPersonalSpaces: everywhere,
          allTeamSpaces: everywhere,
          integrationId: GMAIL,
          authKey: "google",
          systemClientRef: SYS,
          clientId: null,
          clientSecretEncrypted: "",
          // A client reaching every space carries the org default flag; a space's default is its own choice row.
          isDefault: everywhere,
        });
        // No space choice is written: the space resolves its default when read.
        expect(await spaceClientChoice(ctx.defaultSpaceId, GMAIL, "google")).toBeUndefined();

        const listed = await listEnvelope("space");
        expect(listed.data).toEqual([
          expect.objectContaining({
            client_ref: body.id,
            access: expect.objectContaining({ all_team_spaces: everywhere }),
            system_client_ref: SYS,
            available: true,
          }),
        ]);
        expect(listed.default).toEqual({ client_ref: body.id, inherited: true });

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

    it("a second adoption reaching every space is not the org default", async () => {
      const first = await adopt("everywhere", SYS);
      const second = await adopt("everywhere", SYS_2);
      expect((await rowOf(first))!.isDefault).toBe(true);
      expect((await rowOf(second))!.isDefault).toBe(false);
    });

    it("a second adoption in a space writes no choice: with two and none chosen, the space has no default", async () => {
      await adopt("home", SYS);
      await adopt("home", SYS_2);
      expect(await spaceClientChoice(ctx.defaultSpaceId, GMAIL, "google")).toBeUndefined();
      expect((await listEnvelope("space")).default).toBeNull();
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
      const res = await adoptAt("home", body);
      await expectProblem(res, 400, { code: "validation_failed" });
      expect(await db.select().from(integrationOauthClients)).toHaveLength(0);
    });

    it("refuses an unknown ref, blaming system_client_ref", async () => {
      await expectProblem(await adoptAt("home", "nope"), 400, {
        code: "invalid_request",
        param: "system_client_ref",
      });
    });

    it("refuses a ref declared for another auth key of the same integration", async () => {
      await expectProblem(await adoptAt("home", SYS_OTHER_AUTH), 400, {
        code: "invalid_request",
        param: "system_client_ref",
      });
    });

    it("refuses a ref declared for another integration", async () => {
      await expectProblem(await adoptAt("home", SYS_DRIVE), 400, {
        code: "invalid_request",
        param: "system_client_ref",
      });
    });
  });

  describe("3. one adoption per organization", () => {
    it("refuses a duplicate with 409 system_client_already_adopted, whatever the reach", async () => {
      for (const [first, second] of [
        ["home", "home"],
        ["everywhere", "everywhere"],
        ["home", "everywhere"],
      ] as const) {
        await truncateAll();
        ctx = await createTestContext({ orgSlug: "myorg" });
        spaceJson = authHeaders(ctx, { "Content-Type": "application/json" });
        await seedPackage({
          id: GMAIL,
          orgId: ctx.orgId,
          type: "integration",
          source: "local",
          draftManifest: manifestOf(GMAIL),
        });
        await adopt(first);
        await expectProblem(await adoptAt(second, SYS), 409, {
          code: "system_client_already_adopted",
        });
      }
    });

    it("refuses a second adoption asked from another team space", async () => {
      const team = await seedSpace({ orgId: ctx.orgId, name: "Elsewhere" });
      await seedSpacePackage(team.id, GMAIL);
      await adopt("home");
      const res = await app.request(`${SPACE()}/auths/google/oauth-clients`, {
        method: "POST",
        headers: authHeaders(ctx, { "Content-Type": "application/json", "X-Space-Id": team.id }),
        body: JSON.stringify({ system_client_ref: SYS }),
      });
      await expectProblem(res, 409, { code: "system_client_already_adopted" });
      expect(await db.select().from(integrationOauthClients)).toHaveLength(1);
    });

    it("lets another organization adopt the same client", async () => {
      const otherOrg = await createTestContext({ orgSlug: "otherorg" });
      await seedOAuthClient({
        orgId: otherOrg.orgId,
        integrationId: GMAIL,
        authKey: "google",
        systemClientRef: SYS,
      });
      const mine = await adopt("home");
      expect((await rowOf(mine))!.orgId).toBe(ctx.orgId);
    });
  });

  describe("4. secret hygiene", () => {
    it("never carries the platform client_id or secret in the response, listing or audit", async () => {
      const res = await adoptAt("home", SYS);
      const created = await res.text();
      expect(res.status).toBe(201);
      const listing = JSON.stringify(await list("space"));
      const orgRes = await adoptAt("everywhere", SYS_2);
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
    type Where = "home-only" | "whole-org" | "chosen-elsewhere" | "other-org";
    type Declared = "declared" | "removed";
    type Match = "matching" | "different-auth";

    const rows: Array<{ where: Where; declared: Declared; match: Match }> = [];
    for (const where of ["home-only", "whole-org", "chosen-elsewhere", "other-org"] as const) {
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
        "home-only": { orgId: ctx.orgId, allPersonalSpaces: false, allTeamSpaces: false },
        "whole-org": { orgId: ctx.orgId, allPersonalSpaces: true, allTeamSpaces: true },
        "chosen-elsewhere": { orgId: ctx.orgId, allPersonalSpaces: false, allTeamSpaces: false },
        "other-org": {
          orgId: otherOrg.orgId,
          allPersonalSpaces: true,
          allTeamSpaces: true,
        },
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
        })
        .returning({ id: integrationOauthClients.id });
      if (where === "chosen-elsewhere") {
        await db
          .insert(integrationOauthClientSpaces)
          .values({ clientId: row!.id, spaceId: otherSpace.id, orgId: ctx.orgId });
      }
      if (declared === "removed") __resetSystemIntegrationsForTest();

      const resolved = await resolveIntegrationClientById(
        row!.id,
        { orgId: ctx.orgId },
        GMAIL,
        "google",
        undefined,
      );

      // A client is looked up by its org alone: the caller's space is no part of the lookup
      // (reach bounds where a connection it minted is served, not who may read its credentials).
      const resolves = where !== "other-org" && declared === "declared" && match === "matching";
      if (resolves) {
        expect(resolved).toMatchObject({ clientId: REAL_CLIENT_ID, clientSecret: REAL_SECRET });
      } else {
        expect(resolved).toBeNull();
      }
    });

    it("a bare platform client id resolves to nothing", async () => {
      expect(
        await resolveIntegrationClientById(SYS, { orgId: ctx.orgId }, GMAIL, "google", undefined),
      ).toBeNull();
    });

    it("the listed client_ref of an adoption is the row UUID, not the platform id", async () => {
      const id = await adopt("everywhere");
      const [listed] = await list("space");
      expect(listed!.client_ref).toBe(id);
      expect(listed!.client_ref).not.toBe(SYS);
    });
  });

  describe("6. dangling adoption (platform client removed from the env)", () => {
    it("is listed unavailable, refuses connect, update and set-default, and can be deleted", async () => {
      const id = await adopt("home");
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
    it("refuses PATCH of an adopted client, home-only or whole-org", async () => {
      const homeRow = await adopt("home");
      const everywhereRow = await adopt("everywhere", SYS_2);
      const byHomeRow = await app.request(`${SPACE()}/oauth-clients/${homeRow}`, {
        method: "PATCH",
        headers: spaceJson,
        body: JSON.stringify({
          client_secret: "x",
          token_endpoint_auth_method: "client_secret_post",
        }),
      });
      await expectProblem(byHomeRow, 400, { code: "invalid_request" });
      const byEverywhereRow = await app.request(`${SPACE()}/oauth-clients/${everywhereRow}`, {
        method: "PATCH",
        headers: spaceJson,
        body: JSON.stringify({ redirect_uri: "https://example.test/cb" }),
      });
      await expectProblem(byEverywhereRow, 400, { code: "invalid_request" });
      expect((await rowOf(homeRow))!.redirectUri).toBeNull();
    });

    it("DELETE removes the connections pinned to the adoption", async () => {
      const id = await adopt("home");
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
    it("is inactive without a row, and an offer reaching the space activates it", async () => {
      expect(await isIntegrationActive(GMAIL, ctx.defaultSpaceId)).toBe(false);
      await seedOrgOffer(ctx.orgId, GMAIL);
      expect(await isIntegrationActive(GMAIL, ctx.defaultSpaceId)).toBe(true);
    });

    it("adopting a client does not activate the integration", async () => {
      await adopt("everywhere");
      expect(await isIntegrationActive(GMAIL, ctx.defaultSpaceId)).toBe(false);
    });
  });
});
