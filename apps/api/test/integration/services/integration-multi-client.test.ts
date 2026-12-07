// SPDX-License-Identifier: Apache-2.0

/**
 * Multiple OAuth clients per integration (issue #723, #2505): a platform client
 * (SYSTEM_INTEGRATIONS) is only ever USED through an adopting
 * `integration_oauth_clients` row (`system_client_ref`, no credential of its own),
 * next to the org's own custom clients. A connection pins WHICH client minted it
 * via `client_ref` — a client row UUID or a client-metadata-document URL; token
 * refresh resolves that row's credentials (an adopting row: the registry's, at use).
 * A platform client id is NOT a `client_ref` and the platform client is not a tier
 * of the connect cascade. Covers:
 *   - persist stamps `client_ref` (round-trip insert/update), and the row takes
 *     its client's tier as its scope
 *   - `resolveIntegrationClientById` (adopted / custom-by-id / cross-scope / public)
 *   - refresh-context resolution by `client_ref`
 *   - the client listing + default resolution (space choice, else org default)
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { db, truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import {
  seedOAuthClient,
  seedPackage,
  seedSpace,
  seedSpaceClientChoice,
  WHOLE_ORG_ACCESS,
  spaceClientChoice,
} from "../../helpers/seed.ts";
import { EncryptionKeyUnavailableError } from "../../../src/lib/stored-credential.ts";
import {
  integrationConnections,
  integrationOauthClients,
  spacePackages,
} from "@appstrate/db/schema";
import { and, eq } from "drizzle-orm";
import { saveIntegrationConnection } from "../../../src/services/integration-connections.ts";
import {
  listIntegrationClients,
  resolveIntegrationClientById,
  resolveConnectClient,
  loadConnectDefaults,
  deleteIntegrationOAuthClient,
  setIntegrationOAuthClientAccess,
  setSpaceDefaultIntegrationClient,
} from "../../../src/services/oauth-clients.ts";
import { ensureIntegrationOAuthClient } from "../../../src/services/integration-oauth-provisioning.ts";
import type { IntegrationManifest } from "@appstrate/core/integration";
import { buildIntegrationOAuthRefreshContext } from "../../../src/services/integration-token-refresh.ts";
import {
  initSystemIntegrations,
  __resetSystemIntegrationsForTest,
} from "../../../src/services/integration-client-registry.ts";
import type { SpaceScope } from "../../../src/lib/scope.ts";
import type { Actor } from "@appstrate/connect";
import type { AfpsManifestAuth } from "../../../src/services/integration-manifest-helpers.ts";

/** A caller holding every configure permission: governance is not what this file is about. */
const GOVERNOR = { configuresOrg: true, configuresSpace: () => true };

const INTEGRATION = "@appstrate/integration-gmail";
const AUTH_KEY = "google";
const SYSTEM_ID = "gmail-system";

const OAUTH2_AUTH: AfpsManifestAuth = {
  type: "oauth2",
  token_endpoint: "https://oauth2.googleapis.com/token",
} as AfpsManifestAuth;

const PUBLIC_AUTH: AfpsManifestAuth = {
  type: "oauth2",
  token_endpoint: "https://oauth2.googleapis.com/token",
  token_endpoint_auth_method: "none",
} as AfpsManifestAuth;

const LOCAL_MANIFEST = {
  source: {
    kind: "local",
    server: {
      type: "node",
      entry_point: "server/index.js",
      mcp_config: { command: "node", args: ["server/index.js"] },
    },
  },
} as unknown as IntegrationManifest;

describe("integration multi-client", () => {
  let ctx: TestContext;
  let scope: SpaceScope;
  let actor: Actor;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "multiclient" });
    scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    actor = { type: "user", id: ctx.user.id };
    await seedPackage({ id: INTEGRATION, orgId: ctx.orgId, type: "integration", source: "local" });
    __resetSystemIntegrationsForTest();
  });

  afterEach(() => __resetSystemIntegrationsForTest());

  /** The default space chooses `clientId` (its own client or an org client) for the auth. */
  async function chooseForSpace(clientId: string): Promise<void> {
    await seedSpaceClientChoice(ctx.defaultSpaceId, INTEGRATION, AUTH_KEY, clientId);
  }

  async function readChoice(): Promise<string | undefined> {
    return spaceClientChoice(ctx.defaultSpaceId, INTEGRATION, AUTH_KEY);
  }

  /**
   * A custom client of the default space; return its id. `chosen` (default true) makes it the
   * space's default, mirroring `createIntegrationOAuthClient` for a first client.
   */
  function seedCustomClient(clientId: string, secret: string, chosen = true): Promise<string> {
    return seedOAuthClient({
      orgId: ctx.orgId,
      homeSpaceId: ctx.defaultSpaceId,
      integrationId: INTEGRATION,
      authKey: AUTH_KEY,
      clientId,
      clientSecret: secret,
      isDefault: chosen,
    });
  }

  /** A whole-organization custom client; `isDefault` flags it the org default. */
  function seedOrgClient(clientId: string, isDefault: boolean): Promise<string> {
    return seedOAuthClient({
      orgId: ctx.orgId,
      access: WHOLE_ORG_ACCESS,
      integrationId: INTEGRATION,
      authKey: AUTH_KEY,
      clientId,
      clientSecret: "org-secret",
      isDefault,
    });
  }

  function seedSystemClient(clientSecret = "sys-secret"): void {
    initSystemIntegrations([
      {
        id: INTEGRATION,
        clients: [
          {
            id: SYSTEM_ID,
            auth_key: AUTH_KEY,
            client_id: "sys-client.apps.googleusercontent.com",
            client_secret: clientSecret,
          },
        ],
      },
    ]);
  }

  /**
   * A row adopting the platform client `SYSTEM_ID`, at the org tier (`space: false`) or the
   * default space's; return its id. `isDefault` (default true) makes it its tier's default.
   */
  function seedAdoption(opts: { space: boolean; isDefault?: boolean }): Promise<string> {
    return seedOAuthClient({
      orgId: ctx.orgId,
      ...(opts.space ? {} : { access: WHOLE_ORG_ACCESS }),
      integrationId: INTEGRATION,
      authKey: AUTH_KEY,
      systemClientRef: SYSTEM_ID,
      isDefault: opts.isDefault ?? true,
    });
  }

  async function connect(clientRef?: string) {
    return saveIntegrationConnection(scope, {
      packageId: INTEGRATION,
      authKey: AUTH_KEY,
      accountId: "alice@example.com",
      credentials: { access_token: "tok", refresh_token: "rt" },
      identityClaims: { email: "alice@example.com" },
      actor,
      ...(clientRef ? { clientRef } : {}),
    });
  }

  async function readClientRef(connectionId: string): Promise<string | null> {
    const [row] = await db
      .select({ clientRef: integrationConnections.clientRef })
      .from(integrationConnections)
      .where(eq(integrationConnections.id, connectionId))
      .limit(1);
    return row!.clientRef;
  }

  /** The insert response is not an owner view: the origin is read from the row. */
  async function readOriginSpaceId(connectionId: string): Promise<string | null> {
    const [row] = await db
      .select({ originSpaceId: integrationConnections.originSpaceId })
      .from(integrationConnections)
      .where(eq(integrationConnections.id, connectionId))
      .limit(1);
    return row!.originSpaceId;
  }

  describe("persist stamps client_ref", () => {
    it("stores the adopting row's id on insert, org-scoped for a whole-org adoption", async () => {
      seedSystemClient();
      const adoptionId = await seedAdoption({ space: false });
      const created = await connect(adoptionId);
      expect(await readClientRef(created.id)).toBe(adoptionId);
      expect(created).toMatchObject({ scope: "org", spaceId: null });
      expect(created).toMatchObject({ origin_space_id: ctx.defaultSpaceId });
      expect(await readOriginSpaceId(created.id)).toBe(ctx.defaultSpaceId);
    });

    it("stores the adopting row's id on insert, org-scoped too for a home-only adoption", async () => {
      // A member's connection is org-scoped whatever client minted it; the client's reach bounds
      // where it is served, not where it is stored.
      seedSystemClient();
      const adoptionId = await seedAdoption({ space: true });
      const created = await connect(adoptionId);
      expect(await readClientRef(created.id)).toBe(adoptionId);
      expect(created).toMatchObject({ scope: "org", spaceId: null });
      expect(await readOriginSpaceId(created.id)).toBe(ctx.defaultSpaceId);
    });

    it("stores the custom client id on insert, org-scoped though the client is home-only", async () => {
      const customId = await seedCustomClient("org-client", "org-secret");
      const created = await connect(customId);
      expect(await readClientRef(created.id)).toBe(customId);
      expect(created).toMatchObject({ scope: "org", spaceId: null });
      expect(await readOriginSpaceId(created.id)).toBe(ctx.defaultSpaceId);
    });

    it("leaves client_ref NULL when omitted (non-oauth2 callers), at org scope", async () => {
      const created = await connect();
      expect(await readClientRef(created.id)).toBeNull();
      expect(created.scope).toBe("org");
    });

    it("refuses a custom client id that names no client", async () => {
      await expect(connect(crypto.randomUUID())).rejects.toMatchObject({ status: 404 });
    });

    it("re-stamps the client_ref on reconnect (update-owned)", async () => {
      const customId = await seedCustomClient("org-client", "org-secret");
      const created = await connect(customId);
      expect(await readClientRef(created.id)).toBe(customId);
      // Reconnect via the same row, now minted by an org adoption of the platform client.
      seedSystemClient();
      const adoptionId = await seedAdoption({ space: false, isDefault: false });
      await saveIntegrationConnection(scope, {
        packageId: INTEGRATION,
        authKey: AUTH_KEY,
        accountId: "alice@example.com",
        credentials: { access_token: "tok2", refresh_token: "rt2" },
        identityClaims: { email: "alice@example.com" },
        actor,
        connectionId: created.id,
        clientRef: adoptionId,
      });
      expect(await readClientRef(created.id)).toBe(adoptionId);
      const [row] = await db
        .select({
          spaceId: integrationConnections.spaceId,
          originSpaceId: integrationConnections.originSpaceId,
        })
        .from(integrationConnections)
        .where(eq(integrationConnections.id, created.id));
      // The row was org-scoped from its first connect; reconnecting changes the stamp only.
      expect(row).toEqual({ spaceId: null, originSpaceId: ctx.defaultSpaceId });
    });
  });

  describe("resolveIntegrationClientById", () => {
    it("resolves an ADOPTING row to the PLATFORM client's credentials", async () => {
      seedSystemClient("sys-secret");
      const adoptionId = await seedAdoption({ space: false });
      const c = await resolveIntegrationClientById(
        adoptionId,
        { orgId: ctx.orgId },
        INTEGRATION,
        AUTH_KEY,
        undefined,
      );
      expect(c).toEqual({
        clientId: "sys-client.apps.googleusercontent.com",
        clientSecret: "sys-secret",
        tokenEndpointAuthMethod: undefined,
      });
    });

    it("does NOT resolve a bare platform client id (it is not a client_ref)", async () => {
      seedSystemClient("sys-secret");
      const c = await resolveIntegrationClientById(
        SYSTEM_ID,
        { orgId: ctx.orgId },
        INTEGRATION,
        AUTH_KEY,
        undefined,
      );
      expect(c).toBeNull();
    });

    it("resolves the org's CUSTOM client by id (scoped)", async () => {
      const customId = await seedCustomClient("custom-client-id", "custom-secret");
      const c = await resolveIntegrationClientById(
        customId,
        { orgId: ctx.orgId },
        INTEGRATION,
        AUTH_KEY,
        undefined,
      );
      expect(c).toEqual({
        clientId: "custom-client-id",
        clientSecret: "custom-secret",
        tokenEndpointAuthMethod: undefined,
      });
    });

    it("does NOT resolve a custom id belonging to another organization (escalation guard)", async () => {
      const customId = await seedCustomClient("custom-client-id", "custom-secret");
      const other = await createTestContext({ orgSlug: "otherorg" });
      const c = await resolveIntegrationClientById(
        customId,
        { orgId: other.orgId },
        INTEGRATION,
        AUTH_KEY,
        undefined,
      );
      expect(c).toBeNull();
    });

    it("does NOT resolve a custom id for a different integration (escalation guard)", async () => {
      const customId = await seedCustomClient("custom-client-id", "custom-secret");
      const c = await resolveIntegrationClientById(
        customId,
        { orgId: ctx.orgId },
        "@other/integration",
        AUTH_KEY,
        undefined,
      );
      expect(c).toBeNull();
    });

    it("answers 503 for a secret under a kid the keyring lacks, null for an unreadable one", async () => {
      // `null` reads as "unrefreshable" and counts the connection toward a reconnect;
      // a missing key is the operator's to restore, so it must not.
      const customId = await seedCustomClient("custom-client-id", "custom-secret");
      const setSecret = (clientSecretEncrypted: string) =>
        db
          .update(integrationOauthClients)
          .set({ clientSecretEncrypted })
          .where(eq(integrationOauthClients.id, customId));
      const resolve = () =>
        resolveIntegrationClientById(
          customId,
          { orgId: ctx.orgId },
          INTEGRATION,
          AUTH_KEY,
          undefined,
        );

      await setSecret(`v1:k0gone:${Buffer.alloc(40).toString("base64")}`);
      await expect(resolve()).rejects.toMatchObject({
        status: 503,
        code: "encryption_key_unavailable",
      });
      await setSecret("v1:not-a-real-envelope");
      expect(await resolve()).toBeNull();
    });

    it("returns null when the id resolves to neither a system nor a custom client", async () => {
      const c = await resolveIntegrationClientById(
        "unknown-id",
        { orgId: ctx.orgId },
        INTEGRATION,
        AUTH_KEY,
        undefined,
      );
      expect(c).toBeNull();
    });

    it("returns null when an adopted platform client was remapped to another integration", async () => {
      const adoptionId = await seedAdoption({ space: false });
      initSystemIntegrations([
        {
          id: "@other/integration",
          clients: [
            {
              id: SYSTEM_ID,
              auth_key: AUTH_KEY,
              client_id: "other-client",
              client_secret: "other-secret",
            },
          ],
        },
      ]);
      const c = await resolveIntegrationClientById(
        adoptionId,
        { orgId: ctx.orgId },
        INTEGRATION,
        AUTH_KEY,
        undefined,
      );
      expect(c).toBeNull();
    });

    it("drops the secret for a public client (auth_method=none) — adopted platform client", async () => {
      seedSystemClient("should-be-ignored");
      const adoptionId = await seedAdoption({ space: false });
      const c = await resolveIntegrationClientById(
        adoptionId,
        { orgId: ctx.orgId },
        INTEGRATION,
        AUTH_KEY,
        "none",
      );
      // The method comes back WITH the credentials, and the two agree: no
      // caller downstream re-derives it from the empty secret.
      expect(c).toEqual({
        clientId: "sys-client.apps.googleusercontent.com",
        clientSecret: "",
        tokenEndpointAuthMethod: "none",
      });
    });

    it("drops the secret for a public client (auth_method=none) — custom (no decrypt)", async () => {
      const customId = await seedCustomClient("custom-client-id", "custom-secret");
      const c = await resolveIntegrationClientById(
        customId,
        { orgId: ctx.orgId },
        INTEGRATION,
        AUTH_KEY,
        "none",
      );
      expect(c).toEqual({
        clientId: "custom-client-id",
        clientSecret: "",
        tokenEndpointAuthMethod: "none",
      });
    });
  });

  describe("buildIntegrationOAuthRefreshContext resolves by client_ref", () => {
    it("uses the PLATFORM client's credentials for an adopting row's id", async () => {
      seedSystemClient("sys-secret");
      const adoptionId = await seedAdoption({ space: false });
      const ctxOut = await buildIntegrationOAuthRefreshContext(
        INTEGRATION,
        AUTH_KEY,
        LOCAL_MANIFEST,
        OAUTH2_AUTH,
        { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
        { clientRef: adoptionId, oauthResource: null },
      );
      expect(ctxOut).not.toBeNull();
      expect(ctxOut!.clientId).toBe("sys-client.apps.googleusercontent.com");
      expect(ctxOut!.clientSecret).toBe("sys-secret");
    });

    it("returns null for a bare platform client id", async () => {
      seedSystemClient("sys-secret");
      const ctxOut = await buildIntegrationOAuthRefreshContext(
        INTEGRATION,
        AUTH_KEY,
        LOCAL_MANIFEST,
        OAUTH2_AUTH,
        { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
        { clientRef: SYSTEM_ID, oauthResource: null },
      );
      expect(ctxOut).toBeNull();
    });

    it("returns null when the adopted platform client was removed from the deployment", async () => {
      seedSystemClient("sys-secret");
      const adoptionId = await seedAdoption({ space: false });
      __resetSystemIntegrationsForTest();
      const ctxOut = await buildIntegrationOAuthRefreshContext(
        INTEGRATION,
        AUTH_KEY,
        LOCAL_MANIFEST,
        OAUTH2_AUTH,
        { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
        { clientRef: adoptionId, oauthResource: null },
      );
      expect(ctxOut).toBeNull();
    });

    it("uses the org's CUSTOM client for a custom id", async () => {
      const customId = await seedCustomClient("custom-client-id", "custom-secret");
      const ctxOut = await buildIntegrationOAuthRefreshContext(
        INTEGRATION,
        AUTH_KEY,
        LOCAL_MANIFEST,
        OAUTH2_AUTH,
        { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
        { clientRef: customId, oauthResource: null },
      );
      expect(ctxOut).not.toBeNull();
      expect(ctxOut!.clientId).toBe("custom-client-id");
      expect(ctxOut!.clientSecret).toBe("custom-secret");
    });

    it("returns null when the pinned client id is no longer configured", async () => {
      const ctxOut = await buildIntegrationOAuthRefreshContext(
        INTEGRATION,
        AUTH_KEY,
        LOCAL_MANIFEST,
        OAUTH2_AUTH,
        { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
        { clientRef: "removed-id", oauthResource: null },
      );
      expect(ctxOut).toBeNull();
    });

    it("returns null for a NULL client_ref (oauth2 invariant — must never resolve a client)", async () => {
      // A non-oauth2 row should never reach this path; if it does, refresh skips
      // rather than guessing a client. A custom row present must NOT be picked up.
      await seedCustomClient("should-not-be-used", "secret");
      const ctxOut = await buildIntegrationOAuthRefreshContext(
        INTEGRATION,
        AUTH_KEY,
        LOCAL_MANIFEST,
        OAUTH2_AUTH,
        { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
        { clientRef: null, oauthResource: null },
      );
      expect(ctxOut).toBeNull();
    });

    it("never exposes a secret for a public adopted platform client (auth_method=none)", async () => {
      seedSystemClient("should-be-ignored");
      const adoptionId = await seedAdoption({ space: false });
      const ctxOut = await buildIntegrationOAuthRefreshContext(
        INTEGRATION,
        AUTH_KEY,
        LOCAL_MANIFEST,
        PUBLIC_AUTH,
        { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
        { clientRef: adoptionId, oauthResource: null },
      );
      expect(ctxOut).not.toBeNull();
      expect(ctxOut!.clientSecret).toBe("");
    });
  });

  describe("round-trip: connect through an adopting row → refresh resolves the platform client", () => {
    it("pins the row's id on connect and resolves the platform credentials on refresh", async () => {
      seedSystemClient("rt-secret");
      const adoptionId = await seedAdoption({ space: false });
      const created = await connect(adoptionId);
      const pinned = await readClientRef(created.id);
      expect(pinned).toBe(adoptionId);
      const ctxOut = await buildIntegrationOAuthRefreshContext(
        INTEGRATION,
        AUTH_KEY,
        LOCAL_MANIFEST,
        OAUTH2_AUTH,
        { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
        { clientRef: pinned, oauthResource: null },
      );
      expect(ctxOut!.clientSecret).toBe("rt-secret");
    });
  });

  describe("listIntegrationClients", () => {
    const list = async () =>
      (await listIntegrationClients(scope, INTEGRATION, AUTH_KEY, GOVERNOR, new Set<string>()))
        .clients;

    it("lists nothing for an env-declared platform client nobody adopted", async () => {
      seedSystemClient();
      expect(
        await listIntegrationClients(scope, INTEGRATION, AUTH_KEY, GOVERNOR, new Set<string>()),
      ).toEqual({
        clients: [],
        default: null,
        automatic: null,
        org_default_ref: null,
      });
    });

    it("lists an adopting row with its ref, an opaque fingerprint and no real client id", async () => {
      seedSystemClient();
      const adoptionId = await seedAdoption({ space: true });
      const clients = await list();
      expect(clients).toHaveLength(1);
      expect(clients[0]).toMatchObject({
        client_ref: adoptionId,
        home_space_id: ctx.defaultSpaceId,
        access: { all_personal_spaces: false, all_team_spaces: false, space_ids: [] },
        system_client_ref: SYSTEM_ID,
        available: true,
        has_client_secret: true,
      });
      expect(clients[0]).not.toHaveProperty("is_default");
      // The real system client_id (a deployment secret) must NEVER leak — an
      // adoption has no `client_id` of its own and carries an opaque `sys_` fingerprint.
      expect(clients[0]!.client_id).toBeNull();
      expect(clients[0]!.client_id_fingerprint).toMatch(/^sys_[0-9a-f]{16}$/);
    });

    it("lists a whole-organization adoption to a space, as the inherited default", async () => {
      seedSystemClient();
      const adoptionId = await seedAdoption({ space: false });
      const listed = await listIntegrationClients(
        scope,
        INTEGRATION,
        AUTH_KEY,
        GOVERNOR,
        new Set<string>(),
      );
      expect(listed.clients).toHaveLength(1);
      expect(listed.clients[0]).toMatchObject({
        client_ref: adoptionId,
        home_space_id: ctx.defaultSpaceId,
        access: { all_personal_spaces: true, all_team_spaces: true, space_ids: [] },
        system_client_ref: SYSTEM_ID,
      });
      expect(listed.clients[0]).not.toHaveProperty("default_in_space_ids");
      expect(listed.default).toEqual({ client_ref: adoptionId, inherited: true });
      expect(listed.org_default_ref).toBe(adoptionId);
    });

    it("lists the space's chosen client as default over the org's, both listed", async () => {
      seedSystemClient();
      const adoptionId = await seedAdoption({ space: false });
      const customId = await seedCustomClient("org-client", "org-secret");
      const listed = await listIntegrationClients(
        scope,
        INTEGRATION,
        AUTH_KEY,
        GOVERNOR,
        new Set<string>(),
      );
      expect(listed.clients).toHaveLength(2);
      const custom = listed.clients.find((c) => c.client_ref === customId);
      const adopted = listed.clients.find((c) => c.client_ref === adoptionId);
      expect(custom).toMatchObject({
        client_ref: customId,
        client_id: "org-client",
        system_client_ref: null,
      });
      expect(adopted).toMatchObject({ client_ref: adoptionId, system_client_ref: SYSTEM_ID });
      expect(listed.default).toEqual({ client_ref: customId, inherited: false });
      expect(listed.org_default_ref).toBe(adoptionId);
    });

    it("lists a space's own client that is not chosen as a non-default: the space inherits", async () => {
      seedSystemClient();
      const adoptionId = await seedAdoption({ space: false });
      const customId = await seedCustomClient("org-client", "org-secret", false);
      const listed = await listIntegrationClients(
        scope,
        INTEGRATION,
        AUTH_KEY,
        GOVERNOR,
        new Set<string>(),
      );
      expect(listed.clients.map((c) => c.client_ref)).toContain(customId);
      expect(listed.default).toEqual({ client_ref: adoptionId, inherited: true });
    });

    it("marks an adopting row unavailable, with no client_id nor fingerprint, once the platform client is gone", async () => {
      seedSystemClient();
      await seedAdoption({ space: true });
      __resetSystemIntegrationsForTest();
      const clients = await list();
      expect(clients).toHaveLength(1);
      expect(clients[0]).toMatchObject({
        available: false,
        client_id: null,
        client_id_fingerprint: null,
        system_client_ref: SYSTEM_ID,
      });
    });

    it("returns an empty list when neither system nor custom client exists", async () => {
      expect(await list()).toEqual([]);
    });

    it("never includes a client secret", async () => {
      seedSystemClient();
      await seedCustomClient("org-client", "org-secret");
      for (const c of await list()) {
        expect(Object.keys(c)).not.toContain("client_secret");
        expect(Object.keys(c)).not.toContain("clientSecret");
      }
    });
  });

  describe("setSpaceDefaultIntegrationClient: the space's choice on its placement row", () => {
    async function defaultRef(): Promise<string | undefined> {
      return (
        await listIntegrationClients(scope, INTEGRATION, AUTH_KEY, GOVERNOR, new Set<string>())
      ).default?.client_ref;
    }

    it("makes an adopting row the default by replacing the space's choice", async () => {
      seedSystemClient();
      const customId = await seedCustomClient("org-client", "org-secret");
      const adoptionId = await seedAdoption({ space: true, isDefault: false });
      expect(await defaultRef()).toBe(customId);
      await setSpaceDefaultIntegrationClient(scope, INTEGRATION, AUTH_KEY, adoptionId);
      expect(await defaultRef()).toBe(adoptionId);
      expect(await readChoice()).toBe(adoptionId);
    });

    it("flips back to the custom client", async () => {
      seedSystemClient();
      const customId = await seedCustomClient("org-client", "org-secret");
      const adoptionId = await seedAdoption({ space: true, isDefault: false });
      await setSpaceDefaultIntegrationClient(scope, INTEGRATION, AUTH_KEY, adoptionId);
      expect(await defaultRef()).toBe(adoptionId);
      await setSpaceDefaultIntegrationClient(scope, INTEGRATION, AUTH_KEY, customId);
      expect(await defaultRef()).toBe(customId);
    });

    it("rejects an unknown client ref", async () => {
      seedSystemClient();
      await seedCustomClient("org-client", "org-secret");
      await expect(
        setSpaceDefaultIntegrationClient(scope, INTEGRATION, AUTH_KEY, "does-not-exist"),
      ).rejects.toThrow();
    });

    it("refuses a bare platform client id as the default (a row UUID only)", async () => {
      seedSystemClient();
      await seedAdoption({ space: true });
      await expect(
        setSpaceDefaultIntegrationClient(scope, INTEGRATION, AUTH_KEY, SYSTEM_ID),
      ).rejects.toMatchObject({ status: 400 });
    });

    it("lets the space choose an org client: a row of its own, no flag on the org row", async () => {
      seedSystemClient();
      const orgAdoptionId = await seedAdoption({ space: false, isDefault: false });
      const customId = await seedCustomClient("org-client", "org-secret");
      expect(await defaultRef()).toBe(customId);
      await setSpaceDefaultIntegrationClient(scope, INTEGRATION, AUTH_KEY, orgAdoptionId);
      expect(await readChoice()).toBe(orgAdoptionId);
      expect(await defaultRef()).toBe(orgAdoptionId);
      const [org] = await db
        .select({ isDefault: integrationOauthClients.isDefault })
        .from(integrationOauthClients)
        .where(eq(integrationOauthClients.id, orgAdoptionId));
      expect(org!.isDefault).toBe(false);
    });

    it("null drops the choice: the space inherits the org default again", async () => {
      seedSystemClient();
      const orgAdoptionId = await seedAdoption({ space: false });
      await seedCustomClient("org-client", "org-secret");
      await setSpaceDefaultIntegrationClient(scope, INTEGRATION, AUTH_KEY, null);
      expect(await readChoice()).toBeUndefined();
      expect(await defaultRef()).toBe(orgAdoptionId);
    });

    it("refuses an adoption whose platform client is gone as the default", async () => {
      seedSystemClient();
      const adoptionId = await seedAdoption({ space: true, isDefault: false });
      __resetSystemIntegrationsForTest();
      await expect(
        setSpaceDefaultIntegrationClient(scope, INTEGRATION, AUTH_KEY, adoptionId),
      ).rejects.toMatchObject({ status: 409, code: "system_client_unavailable" });
    });
  });

  describe("resolveConnectClient resolves the effective default", () => {
    function client(id: string, clientId: string, homeSpaceId: string, wholeOrg: boolean) {
      return {
        id,
        home_space_id: homeSpaceId,
        access: { allPersonalSpaces: wholeOrg, allTeamSpaces: wholeOrg, spaceIds: [] as string[] },
        integration_package_id: INTEGRATION,
        auth_key: AUTH_KEY,
        client_id: clientId,
        client_id_fingerprint: null,
        last_refresh_error: null,
        last_refresh_error_at: null,
        clientSecret: "secret",
        has_client_secret: true,
        token_endpoint_auth_method: null,
        redirect_uri: null,
        isDefault: wholeOrg,
        autoProvisioned: false,
        issuer: null,
        secretKeyUnavailable: false,
        system_client_ref: null,
        systemClientUnavailable: false,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      };
    }
    const A = "11111111-1111-4111-8111-111111111111";
    const B = "22222222-2222-4222-8222-222222222222";
    const spaceDefault = client(
      A,
      "space-client-id",
      "spc_00000000-0000-4000-8000-000000000000",
      false,
    );
    const provisionedClient = client(
      B,
      "machine-client-id",
      "spc_00000000-0000-4000-8000-000000000000",
      true,
    );

    it("uses the space's default over the provisioned machine client", () => {
      const out = resolveConnectClient(INTEGRATION, AUTH_KEY, LOCAL_MANIFEST, OAUTH2_AUTH, {
        spaceDefault,
        provisionedClient,
      });
      expect(out.clientRef).toBe(A);
    });

    it("falls back to the provisioned machine client when the space has no default", () => {
      const out = resolveConnectClient(INTEGRATION, AUTH_KEY, LOCAL_MANIFEST, OAUTH2_AUTH, {
        spaceDefault: null,
        provisionedClient,
      });
      expect(out.clientRef).toBe(B);
    });

    it("a single client reaching the space serves it unchosen; a second one with no choice is a 409", async () => {
      const only = await seedCustomClient("unchosen", "secret", false);
      const resolve = async () =>
        resolveConnectClient(
          INTEGRATION,
          AUTH_KEY,
          LOCAL_MANIFEST,
          OAUTH2_AUTH,
          await ensureIntegrationOAuthClient(
            scope,
            INTEGRATION,
            AUTH_KEY,
            LOCAL_MANIFEST,
            OAUTH2_AUTH,
          ),
        );
      expect((await resolve()).clientRef).toBe(only);
      await seedCustomClient("second", "secret", false);
      await expect(resolve()).rejects.toMatchObject({
        status: 409,
        code: "oauth_client_default_missing",
      });
    });

    it("refuses with oauth_client_not_registered when no client exists at all", async () => {
      const resolved = await ensureIntegrationOAuthClient(
        scope,
        INTEGRATION,
        AUTH_KEY,
        LOCAL_MANIFEST,
        OAUTH2_AUTH,
      );
      expect(() =>
        resolveConnectClient(INTEGRATION, AUTH_KEY, LOCAL_MANIFEST, OAUTH2_AUTH, resolved),
      ).toThrow(expect.objectContaining({ status: 409, code: "oauth_client_not_registered" }));
    });

    it("with no default anywhere, the space's own clients decide the refusal", () => {
      const resolve = (spaceHasOwnClients: boolean) => () =>
        resolveConnectClient(INTEGRATION, AUTH_KEY, LOCAL_MANIFEST, OAUTH2_AUTH, {
          spaceDefault: null,
          provisionedClient: null,
          spaceHasOwnClients,
        });
      expect(resolve(true)).toThrow(
        expect.objectContaining({ status: 409, code: "oauth_client_default_missing" }),
      );
      expect(resolve(false)).toThrow(
        expect.objectContaining({ status: 409, code: "oauth_client_not_registered" }),
      );
    });

    it("resolves a chosen org client for the space", async () => {
      const orgClientId = await seedOrgClient("shared-org", true);
      await chooseForSpace(orgClientId);
      const resolved = await ensureIntegrationOAuthClient(
        scope,
        INTEGRATION,
        AUTH_KEY,
        LOCAL_MANIFEST,
        OAUTH2_AUTH,
      );
      expect(
        resolveConnectClient(INTEGRATION, AUTH_KEY, LOCAL_MANIFEST, OAUTH2_AUTH, resolved)
          .clientRef,
      ).toBe(orgClientId);
    });

    it("answers the 503, not the re-register 403, for a secret under a missing kid", async () => {
      const customId = await seedCustomClient("custom-client-id", "custom-secret");
      await db
        .update(integrationOauthClients)
        .set({ clientSecretEncrypted: `v1:k0gone:${Buffer.alloc(40).toString("base64")}` })
        .where(eq(integrationOauthClients.id, customId));
      const resolved = await ensureIntegrationOAuthClient(
        scope,
        INTEGRATION,
        AUTH_KEY,
        LOCAL_MANIFEST,
        OAUTH2_AUTH,
      );
      expect(() =>
        resolveConnectClient(INTEGRATION, AUTH_KEY, LOCAL_MANIFEST, OAUTH2_AUTH, resolved),
      ).toThrow(EncryptionKeyUnavailableError);
    });

    it("refuses to connect when the env declares a platform client nobody adopted", () => {
      // No implicit system client: the connect behaves as for "no client".
      seedSystemClient("sys-secret");
      expect(() =>
        resolveConnectClient(INTEGRATION, AUTH_KEY, LOCAL_MANIFEST, OAUTH2_AUTH, {
          spaceDefault: null,
          provisionedClient: null,
        }),
      ).toThrow(/Administrator must register OAuth client credentials/);
    });

    it("names the offered platform client in the refusal, under its own code", () => {
      seedSystemClient("sys-secret");
      expect(() =>
        resolveConnectClient(INTEGRATION, AUTH_KEY, LOCAL_MANIFEST, OAUTH2_AUTH, {
          spaceDefault: null,
          provisionedClient: null,
        }),
      ).toThrow(
        expect.objectContaining({
          status: 409,
          code: "oauth_client_not_registered",
          extensions: { system_client_refs: [SYSTEM_ID] },
          message: expect.stringContaining(`adopting the platform client '${SYSTEM_ID}'`),
        }),
      );
    });

    it("offers no platform client when the deployment provides none", () => {
      expect(() =>
        resolveConnectClient(INTEGRATION, AUTH_KEY, LOCAL_MANIFEST, OAUTH2_AUTH, {
          spaceDefault: null,
          provisionedClient: null,
        }),
      ).toThrow(
        expect.objectContaining({
          code: "oauth_client_not_registered",
          extensions: { system_client_refs: [] },
        }),
      );
    });

    it("connects through an inherited org adoption, pinning the ROW's id and the platform client_id", async () => {
      seedSystemClient("sys-secret");
      const adoptionId = await seedAdoption({ space: false });
      const resolved = await ensureIntegrationOAuthClient(
        scope,
        INTEGRATION,
        AUTH_KEY,
        LOCAL_MANIFEST,
        OAUTH2_AUTH,
      );
      const out = resolveConnectClient(
        INTEGRATION,
        AUTH_KEY,
        LOCAL_MANIFEST,
        OAUTH2_AUTH,
        resolved,
      );
      expect(out.clientRef).toBe(adoptionId);
      expect(out.clientId).toBe("sys-client.apps.googleusercontent.com");
    });

    it("answers 409 system_client_unavailable for an adoption whose platform client is gone", async () => {
      seedSystemClient("sys-secret");
      await seedAdoption({ space: false });
      __resetSystemIntegrationsForTest();
      const resolved = await ensureIntegrationOAuthClient(
        scope,
        INTEGRATION,
        AUTH_KEY,
        LOCAL_MANIFEST,
        OAUTH2_AUTH,
      );
      expect(() =>
        resolveConnectClient(INTEGRATION, AUTH_KEY, LOCAL_MANIFEST, OAUTH2_AUTH, resolved),
      ).toThrow(expect.objectContaining({ status: 409, code: "system_client_unavailable" }));
    });
  });

  describe("no dangling choice", () => {
    it("a client narrowed out of a space, or deleted, leaves no space choosing it", async () => {
      const team = await seedSpace({ orgId: ctx.orgId, name: "Team" });
      const teamScope = { orgId: ctx.orgId, spaceId: team.id };
      const narrowed = await seedOAuthClient({
        orgId: ctx.orgId,
        homeSpaceId: ctx.defaultSpaceId,
        access: { spaceIds: [team.id] },
        integrationId: INTEGRATION,
        authKey: AUTH_KEY,
      });
      const deleted = await seedOrgClient("deleted", false);
      const kept = await seedOrgClient("kept", true);
      await seedSpaceClientChoice(team.id, INTEGRATION, AUTH_KEY, narrowed);
      await chooseForSpace(deleted);

      await setIntegrationOAuthClientAccess(
        ctx.orgId,
        INTEGRATION,
        narrowed,
        { allPersonalSpaces: false, allTeamSpaces: false, spaceIds: [] },
        GOVERNOR,
        new Set([ctx.defaultSpaceId, team.id]),
      );
      await deleteIntegrationOAuthClient(
        ctx.orgId,
        INTEGRATION,
        deleted,
        GOVERNOR,
        new Set([ctx.defaultSpaceId]),
      );

      const choices = await db
        .select({ choices: spacePackages.oauthClientDefaults })
        .from(spacePackages)
        .where(eq(spacePackages.packageId, INTEGRATION));
      expect(choices.map((row) => row.choices[AUTH_KEY]).filter(Boolean)).toEqual([]);
      for (const space of [scope, teamScope]) {
        expect((await loadConnectDefaults(space, INTEGRATION, AUTH_KEY)).spaceDefault?.id).toBe(
          kept,
        );
      }
    });
  });

  describe("DB partial-unique invariants", () => {
    it("rejects a second flagged org client for the same auth (one org default)", async () => {
      await seedOrgClient("a", true);
      await expect(seedOrgClient("b", true)).rejects.toThrow();
    });

    it("allows N custom clients when only one org row is flagged", async () => {
      await seedOrgClient("a", true);
      await seedOrgClient("b", false);
      await seedCustomClient("c", "sc", false);
      const rows = await db
        .select()
        .from(integrationOauthClients)
        .where(eq(integrationOauthClients.integrationId, INTEGRATION));
      expect(rows).toHaveLength(3);
      expect(rows.filter((r) => r.isDefault)).toHaveLength(1);
    });

    it("holds one choice per space and auth: a new choice replaces the former", async () => {
      await seedCustomClient("a", "sa", true);
      const b = await seedCustomClient("b", "sb", false);
      await setSpaceDefaultIntegrationClient(scope, INTEGRATION, AUTH_KEY, b);
      const [row] = await db
        .select({ choices: spacePackages.oauthClientDefaults })
        .from(spacePackages)
        .where(
          and(
            eq(spacePackages.spaceId, ctx.defaultSpaceId),
            eq(spacePackages.packageId, INTEGRATION),
          ),
        );
      expect(row!.choices).toEqual({ [AUTH_KEY]: b });
    });

    it("rejects a second auto-provisioned client for the same auth (one-auto)", async () => {
      const seedAuto = (clientId: string) =>
        seedOAuthClient({
          orgId: ctx.orgId,
          integrationId: INTEGRATION,
          authKey: AUTH_KEY,
          access: WHOLE_ORG_ACCESS,
          clientId,
          autoProvisioned: true,
        });
      await seedAuto("auto-1");
      // The partial unique idx_ioc_one_auto guarantees DCR find-or-create stays
      // idempotent without the old global UNIQUE.
      await expect(seedAuto("auto-2")).rejects.toThrow();
    });
  });
});
