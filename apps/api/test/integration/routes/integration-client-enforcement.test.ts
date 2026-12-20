// SPDX-License-Identifier: Apache-2.0

/**
 * The organization enforces its default OAuth client
 * (`PUT /api/org-integrations/.../default-client/enforcement`): every space connects through it,
 * whatever door and credential start the connect, no space chooses another, and no client short of
 * every team space is registered. The organization's list names the spaces holding a choice of
 * their own, and `POST …/default-client/reset` drops the named ones.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { and, desc, eq } from "drizzle-orm";
import { auditEvents, integrationConnections, integrationOauthClients } from "@appstrate/db/schema";
import { encryptCredentialEnvelope } from "@appstrate/connect";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import {
  authHeaders,
  createTestContext,
  memberHolding,
  orgOnlyHeaders,
  type TestContext,
} from "../../helpers/auth.ts";
import {
  seedOAuthClient,
  seedPackage,
  seedSpace,
  seedSpaceClientChoice,
  seedSpacePackage,
  spaceClientChoice,
  WHOLE_ORG_ACCESS,
} from "../../helpers/seed.ts";
import { loopbackHeaders } from "../../helpers/loopback.ts";
import { personalOf } from "../../helpers/personal-space.ts";
import { mcpInstanceDispatchHeaders } from "../../helpers/mcp.ts";
import {
  httpHeaderDelivery,
  localIntegrationManifest,
} from "../../helpers/integration-manifests.ts";
import { oauthStateStore } from "../../../src/services/connect/oauth-state-store.ts";

const INTEGRATION = "@myorg/enforced";
const AUTH = "google";
const ORG_BASE = `/api/org-integrations/${INTEGRATION}/auths/${AUTH}`;
const SPACE_BASE = `/api/integrations/${INTEGRATION}/auths/${AUTH}`;
const WHOLE_ORG = { all_team_spaces: true, space_ids: [] };
const HOME_ONLY = { all_team_spaces: false, space_ids: [] };
const app = getTestApp();

let ctx: TestContext;
let orgDefault: string;
let orgOther: string;
let homeClient: string;

/** A client reaching the integration's home (the default space) alone unless `wholeOrg`. */
const seedClient = (clientId: string, opts: { wholeOrg?: boolean; isDefault?: boolean } = {}) =>
  seedOAuthClient({
    orgId: ctx.orgId,
    integrationId: INTEGRATION,
    authKey: AUTH,
    clientId,
    ...(opts.wholeOrg ? { access: WHOLE_ORG_ACCESS } : {}),
    isDefault: opts.isDefault ?? false,
  });

function send(method: string, path: string, headers: Record<string, string>, body?: unknown) {
  return app.request(path, {
    method,
    headers: { ...headers, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const enforce = (enforced: boolean, headers = orgOnlyHeaders(ctx)) =>
  send("PUT", `${ORG_BASE}/default-client/enforcement`, headers, { enforced });

const connect = (door: "oauth2" | "session", headers: Record<string, string>, body: unknown = {}) =>
  send("POST", `${SPACE_BASE}/connect/${door}`, headers, body);

const codeOf = async (res: Response) => ((await res.json()) as { code: string }).code;

interface OrgClientList {
  data: { client_ref: string; connection_count: number }[];
  default_enforced: boolean;
  overrides: { id: string; name: string; value: string; can_reset: boolean }[];
}

/** The spaces of an organization list holding their own choice: `[space, client, can_reset]`. */
const choicesOf = (list: OrgClientList) =>
  list.overrides.map((space) => [space.id, space.value, space.can_reset]).sort();

const resetChoices = (spaceIds: string[], headers = orgOnlyHeaders(ctx)) =>
  send("POST", `${ORG_BASE}/default-client/reset`, headers, { space_ids: spaceIds });

/** The set-default audit rows of the organization: `[space, after]`. */
const setDefaultAudits = async () =>
  (
    await db
      .select({ spaceId: auditEvents.spaceId, after: auditEvents.after })
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.orgId, ctx.orgId),
          eq(auditEvents.action, "integration.default_client.set"),
        ),
      )
  ).map((row) => [row.spaceId, row.after]);

const stateClient = async (res: Response) =>
  (await oauthStateStore.get(((await res.json()) as { state: string }).state))?.integration
    ?.clientRef;

const seedConnection = async (clientRef: string) => {
  const [row] = await db
    .insert(integrationConnections)
    .values({
      integrationId: INTEGRATION,
      authKey: AUTH,
      accountId: "a@example.test",
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
      credentialsEncrypted: encryptCredentialEnvelope({ outputs: { access_token: "t" } }),
      clientRef,
      label: "Connexion",
    })
    .returning();
  return row!;
};

beforeEach(async () => {
  await truncateAll();
  ctx = await createTestContext({ orgSlug: "myorg" });
  await seedPackage({
    id: INTEGRATION,
    orgId: ctx.orgId,
    type: "integration",
    source: "local",
    draftManifest: localIntegrationManifest({
      name: INTEGRATION,
      version: "0.1.0",
      auths: {
        [AUTH]: {
          type: "oauth2",
          authorizationEndpoint: "https://accounts.example.com/authorize",
          tokenEndpoint: "https://accounts.example.com/token",
          requiredScopes: ["openid"],
          authorizedUris: ["https://api.example.com/**"],
          delivery: httpHeaderDelivery({
            name: "Authorization",
            prefix: "Bearer ",
            field: "access_token",
          }),
        },
      },
    }),
    homeSpaceId: ctx.defaultSpaceId,
  });
  await seedSpacePackage(ctx.defaultSpaceId, INTEGRATION);
  orgDefault = await seedClient("org-default", { wholeOrg: true, isDefault: true });
  orgOther = await seedClient("org-other", { wholeOrg: true });
  // The home holds a client reaching it alone, and chose it.
  homeClient = await seedClient("home-own");
  await seedSpaceClientChoice(ctx.defaultSpaceId, INTEGRATION, AUTH, homeClient);
});

describe("returning spaces to the organization's client", () => {
  it("drops the named spaces' choices, audits each as its own door, and answers the list", async () => {
    const other = await seedSpace({ orgId: ctx.orgId, name: "Other" });
    await seedSpaceClientChoice(other.id, INTEGRATION, AUTH, orgOther);
    // A named space holding no choice is left as is, and audits nothing.
    const inheriting = await seedSpace({ orgId: ctx.orgId, name: "Inheriting" });

    const res = await resetChoices([other.id, inheriting.id]);
    expect(res.status).toBe(200);
    expect(choicesOf((await res.json()) as OrgClientList)).toEqual([
      [ctx.defaultSpaceId, homeClient, true],
    ]);
    expect(await spaceClientChoice(other.id, INTEGRATION, AUTH)).toBeUndefined();
    expect(await spaceClientChoice(ctx.defaultSpaceId, INTEGRATION, AUTH)).toBe(homeClient);
    expect(await setDefaultAudits()).toEqual([[other.id, { clientRef: null, level: "space" }]]);
  });

  it("is allowed while the organization enforces its default", async () => {
    await enforce(true);
    const res = await resetChoices([ctx.defaultSpaceId]);
    expect(res.status).toBe(200);
    expect((await res.json()) as OrgClientList).toMatchObject({
      default_enforced: true,
      overrides: [],
    });
    expect(await spaceClientChoice(ctx.defaultSpaceId, INTEGRATION, AUTH)).toBeUndefined();
  });

  it("refuses the whole request when a space is not one the caller sees (404)", async () => {
    const member = await memberHolding(ctx, ["integrations:configure"]);
    // Another member's personal space is never one the caller sees.
    const personal = await personalOf(member);
    for (const unseen of ["spc_unknown", personal.id]) {
      const res = await resetChoices([ctx.defaultSpaceId, unseen]);
      expect(res.status).toBe(404);
    }
    expect(await spaceClientChoice(ctx.defaultSpaceId, INTEGRATION, AUTH)).toBe(homeClient);
    expect(await setDefaultAudits()).toEqual([]);
  });

  it("asks org-integrations:configure (403 for a space administrator)", async () => {
    const member = await memberHolding(ctx, ["integrations:configure", "integrations:connect"]);
    const res = await resetChoices([ctx.defaultSpaceId], orgOnlyHeaders(member));
    expect(res.status).toBe(403);
    expect(await spaceClientChoice(ctx.defaultSpaceId, INTEGRATION, AUTH)).toBe(homeClient);
  });

  it("refuses a body that is not exactly { space_ids } (400)", async () => {
    for (const body of [{}, { space_ids: [] }, { space_ids: [ctx.defaultSpaceId], all: true }]) {
      const res = await send("POST", `${ORG_BASE}/default-client/reset`, orgOnlyHeaders(ctx), body);
      expect(res.status).toBe(400);
    }
  });
});

describe("enforcing and releasing", () => {
  it("enforces the org default, keeps naming the spaces' own choices, and audits the write", async () => {
    const other = await seedSpace({ orgId: ctx.orgId, name: "Other" });
    await seedSpaceClientChoice(other.id, INTEGRATION, AUTH, orgOther);
    await seedConnection(homeClient);
    const ownChoices = [
      [ctx.defaultSpaceId, homeClient, true],
      [other.id, orgOther, true],
    ].sort();

    const before = await send("GET", `${ORG_BASE}/clients`, orgOnlyHeaders(ctx));
    const listedBefore = (await before.json()) as OrgClientList;
    expect(listedBefore.default_enforced).toBe(false);
    expect(choicesOf(listedBefore)).toEqual(ownChoices);
    // What enforcing sets aside is read from the list: the connections each client minted.
    expect(listedBefore.data.find((c) => c.client_ref === homeClient)?.connection_count).toBe(1);

    const res = await enforce(true);
    expect(res.status).toBe(200);
    const enforced = (await res.json()) as OrgClientList;
    expect(enforced).toMatchObject({
      default: { client_ref: orgDefault, inherited: false },
      default_enforced: true,
    });
    // Enforced, the stored choices are kept, and still named.
    expect(choicesOf(enforced)).toEqual(ownChoices);
    const [audit] = await db
      .select({ after: auditEvents.after, spaceId: auditEvents.spaceId })
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.orgId, ctx.orgId),
          eq(auditEvents.action, "integration.default_client.enforcement_set"),
        ),
      )
      .orderBy(desc(auditEvents.createdAt))
      .limit(1);
    expect(audit).toEqual({ after: { enforced: true, clientRef: orgDefault }, spaceId: null });

    // The space list reports the org default as the effective one; its stored choice is kept.
    const spaceList = await send("GET", `${SPACE_BASE}/clients`, authHeaders(ctx));
    const listed = (await spaceList.json()) as Record<string, unknown>;
    expect(listed).toMatchObject({
      default: { client_ref: orgDefault, inherited: true },
      default_enforced: true,
    });
    // The spaces holding their own choice are the organization's to read.
    expect(listed).not.toHaveProperty("overrides");
    expect(await spaceClientChoice(ctx.defaultSpaceId, INTEGRATION, AUTH)).toBe(homeClient);
  });

  it("releasing restores each space's stored choice", async () => {
    await enforce(true);
    expect(await stateClient(await connect("oauth2", authHeaders(ctx)))).toBe(orgDefault);
    expect((await enforce(false)).status).toBe(200);
    expect(await stateClient(await connect("oauth2", authHeaders(ctx)))).toBe(homeClient);
    const list = await send("GET", `${SPACE_BASE}/clients`, authHeaders(ctx));
    expect(await list.json()).toMatchObject({
      default: { client_ref: homeClient, inherited: false },
      default_enforced: false,
    });
  });

  it("follows the default when another whole-org client becomes it", async () => {
    await enforce(true);
    const moved = await send("PUT", `${ORG_BASE}/default-client`, orgOnlyHeaders(ctx), {
      client_ref: orgOther,
    });
    expect(await moved.json()).toMatchObject({ org_default_ref: orgOther, default_enforced: true });
    const flags = await db
      .select({ id: integrationOauthClients.id })
      .from(integrationOauthClients)
      .where(eq(integrationOauthClients.defaultEnforced, true));
    expect(flags).toEqual([{ id: orgOther }]);
    expect(await stateClient(await connect("oauth2", authHeaders(ctx)))).toBe(orgOther);
  });

  it("refuses to enforce a default the org does not have (409)", async () => {
    await db
      .update(integrationOauthClients)
      .set({ isDefault: false })
      .where(eq(integrationOauthClients.orgId, ctx.orgId));
    const res = await enforce(true);
    expect(res.status).toBe(409);
    expect(await codeOf(res)).toBe("oauth_client_default_missing");
  });

  it("asks org-integrations:configure (403 for a space administrator)", async () => {
    const member = await memberHolding(ctx, ["integrations:configure", "integrations:connect"]);
    const res = await enforce(true, orgOnlyHeaders(member));
    expect(res.status).toBe(403);
  });

  it("refuses a body that is not exactly { enforced } (400)", async () => {
    for (const body of [{}, { enforced: "yes" }, { enforced: true, client_ref: orgDefault }]) {
      const res = await send(
        "PUT",
        `${ORG_BASE}/default-client/enforcement`,
        orgOnlyHeaders(ctx),
        body,
      );
      expect(res.status).toBe(400);
    }
  });
});

describe("while enforced", () => {
  beforeEach(async () => {
    expect((await enforce(true)).status).toBe(200);
  });

  /** Every credential that reaches a connect door, each holding the right to choose a client. */
  const CREDENTIALS: Record<string, () => Promise<Record<string, string>>> = {
    "a session": async () => authHeaders(ctx),
    "the chat's loopback bearer": async () => ({
      ...loopbackHeaders(ctx, ctx.orgId, {
        orgRole: "owner",
        permissions: ["integrations:connect", "integrations:configure"],
        spaceIds: [ctx.defaultSpaceId],
      }),
      "X-Space-Id": ctx.defaultSpaceId,
    }),
    "an MCP instance token": async () => ({
      ...(await mcpInstanceDispatchHeaders(app, ctx)),
      "X-Space-Id": ctx.defaultSpaceId,
    }),
  };

  for (const [credential, headers] of Object.entries(CREDENTIALS)) {
    it(`refuses another client chosen with ${credential}, on both doors (409)`, async () => {
      const sent = await headers();
      for (const door of ["oauth2", "session"] as const) {
        for (const clientRef of [orgOther, homeClient]) {
          const res = await connect(door, sent, { client_ref: clientRef });
          expect([door, clientRef, res.status]).toEqual([door, clientRef, 409]);
          expect(await codeOf(res)).toBe("oauth_client_enforced");
        }
        // Naming the enforced client itself is no override.
        const same = await connect(door, sent, { client_ref: orgDefault });
        expect([door, same.status]).toEqual([door, 200]);
      }
    });

    it(`connects through the org default with ${credential}, whatever the space chose`, async () => {
      const res = await connect("oauth2", await headers());
      expect(res.status).toBe(200);
      expect(await stateClient(res)).toBe(orgDefault);
    });
  }

  it("reconnects a connection another client minted through the org default", async () => {
    const row = await seedConnection(homeClient);
    const res = await connect("oauth2", authHeaders(ctx), { connection_id: row.id });
    expect(res.status).toBe(200);
    expect(await stateClient(res)).toBe(orgDefault);
  });

  it("refuses a space's choice (409) and still lets it drop the one it stored", async () => {
    for (const clientRef of [orgOther, homeClient]) {
      const res = await send("PUT", `${SPACE_BASE}/default-client`, authHeaders(ctx), {
        client_ref: clientRef,
      });
      expect([clientRef, res.status]).toEqual([clientRef, 409]);
      expect(await codeOf(res)).toBe("oauth_client_enforced");
    }
    expect(await spaceClientChoice(ctx.defaultSpaceId, INTEGRATION, AUTH)).toBe(homeClient);

    const dropped = await send("PUT", `${SPACE_BASE}/default-client`, authHeaders(ctx), {
      client_ref: null,
    });
    expect(dropped.status).toBe(200);
    expect(await dropped.json()).toMatchObject({
      default: { client_ref: orgDefault, inherited: true },
      default_enforced: true,
    });
    expect(await spaceClientChoice(ctx.defaultSpaceId, INTEGRATION, AUTH)).toBeUndefined();
  });

  it("refuses registering a client short of every team space (409), and registers a whole-org one", async () => {
    const body = { client_id: "new", client_secret: "secret" };
    for (const access of [undefined, HOME_ONLY]) {
      const narrow = await send("POST", `${SPACE_BASE}/oauth-clients`, authHeaders(ctx), {
        ...body,
        ...(access ? { access } : {}),
      });
      expect(narrow.status).toBe(409);
      expect(await codeOf(narrow)).toBe("oauth_client_enforced");
    }
    const whole = await send("POST", `${SPACE_BASE}/oauth-clients`, authHeaders(ctx), {
      ...body,
      access: WHOLE_ORG,
    });
    expect(whole.status).toBe(201);
    // The enforced default stays the default.
    const list = await send("GET", `${ORG_BASE}/clients`, orgOnlyHeaders(ctx));
    expect(await list.json()).toMatchObject({
      org_default_ref: orgDefault,
      default_enforced: true,
    });
  });

  it("still deletes a client reaching the home alone, the cleanup an administrator needs", async () => {
    const res = await send(
      "DELETE",
      `/api/integrations/${INTEGRATION}/oauth-clients/${homeClient}`,
      authHeaders(ctx),
    );
    expect(res.status).toBe(204);
    expect(await spaceClientChoice(ctx.defaultSpaceId, INTEGRATION, AUTH)).toBeUndefined();
  });

  it("releases the enforcement with the default, when the default stops reaching every team space", async () => {
    // The only whole-org client left: narrowing it leaves the organization without a default.
    await db.delete(integrationOauthClients).where(eq(integrationOauthClients.id, orgOther));
    const narrowed = await send(
      "PUT",
      `/api/integrations/${INTEGRATION}/oauth-clients/${orgDefault}/access`,
      authHeaders(ctx),
      HOME_ONLY,
    );
    expect(narrowed.status).toBe(200);
    const [row] = await db
      .select({
        isDefault: integrationOauthClients.isDefault,
        enforced: integrationOauthClients.defaultEnforced,
      })
      .from(integrationOauthClients)
      .where(eq(integrationOauthClients.id, orgDefault));
    expect(row).toEqual({ isDefault: false, enforced: false });
    // The space's stored choice applies again.
    expect(await stateClient(await connect("oauth2", authHeaders(ctx)))).toBe(homeClient);
  });
});
