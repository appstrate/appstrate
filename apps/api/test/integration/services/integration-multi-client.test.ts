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
 *   - the client listing + default precedence (`pickDefault(space, org)`)
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { db, truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedPackage } from "../../helpers/seed.ts";
import { encryptCredentials } from "@appstrate/connect";
import { EncryptionKeyUnavailableError } from "../../../src/lib/stored-credential.ts";
import { integrationConnections, integrationOauthClients } from "@appstrate/db/schema";
import { and, eq } from "drizzle-orm";
import {
  saveIntegrationConnection,
  listIntegrationClients,
  resolveIntegrationClientById,
  resolveConnectClient,
  setDefaultIntegrationClient,
  type ResolvedOAuthConnect,
} from "../../../src/services/integration-connections.ts";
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

  /**
   * Insert a custom per-space OAuth client row directly; return its id.
   * `isDefault` defaults to true (the first registered custom wins, mirroring
   * `createIntegrationOAuthClient`); pass false to seed an additional non-default
   * client without tripping the one-default partial unique.
   */
  async function seedCustomClient(
    clientId: string,
    secret: string,
    isDefault = true,
  ): Promise<string> {
    const [row] = await db
      .insert(integrationOauthClients)
      .values({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        integrationId: INTEGRATION,
        authKey: AUTH_KEY,
        clientId,
        clientSecretEncrypted: encryptCredentials({ client_secret: secret }),
        isDefault,
      })
      .returning({ id: integrationOauthClients.id });
    return row!.id;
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
   * Insert a row adopting the platform client `SYSTEM_ID`, at the org tier (`space: false`)
   * or the default space's; return its id. No credential is stored on it.
   */
  async function seedAdoption(opts: { space: boolean; isDefault?: boolean }): Promise<string> {
    const [row] = await db
      .insert(integrationOauthClients)
      .values({
        orgId: ctx.orgId,
        spaceId: opts.space ? ctx.defaultSpaceId : null,
        integrationId: INTEGRATION,
        authKey: AUTH_KEY,
        clientId: "",
        clientSecretEncrypted: "",
        systemClientRef: SYSTEM_ID,
        isDefault: opts.isDefault ?? true,
      })
      .returning({ id: integrationOauthClients.id });
    return row!.id;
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
    it("stores the adopting row's id on insert, at org scope for an org adoption", async () => {
      seedSystemClient();
      const adoptionId = await seedAdoption({ space: false });
      const created = await connect(adoptionId);
      expect(await readClientRef(created.id)).toBe(adoptionId);
      expect(created).toMatchObject({ scope: "org", spaceId: null });
      expect(created).toMatchObject({ origin_space_id: ctx.defaultSpaceId });
      expect(await readOriginSpaceId(created.id)).toBe(ctx.defaultSpaceId);
    });

    it("stores the adopting row's id on insert, at space scope for a space adoption", async () => {
      seedSystemClient();
      const adoptionId = await seedAdoption({ space: true });
      const created = await connect(adoptionId);
      expect(await readClientRef(created.id)).toBe(adoptionId);
      expect(created).toMatchObject({ scope: "space", spaceId: ctx.defaultSpaceId });
      expect(await readOriginSpaceId(created.id)).toBeNull();
    });

    it("stores the custom client id on insert, scoped to the client's space", async () => {
      const customId = await seedCustomClient("org-client", "org-secret");
      const created = await connect(customId);
      expect(await readClientRef(created.id)).toBe(customId);
      expect(created).toMatchObject({ scope: "space", spaceId: ctx.defaultSpaceId });
      expect(await readOriginSpaceId(created.id)).toBeNull();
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
      // An org adoption serves the org: the reconnect widened the row.
      expect(row).toEqual({ spaceId: null, originSpaceId: ctx.defaultSpaceId });
    });
  });

  describe("resolveIntegrationClientById", () => {
    it("resolves an ADOPTING row to the PLATFORM client's credentials", async () => {
      seedSystemClient("sys-secret");
      const adoptionId = await seedAdoption({ space: false });
      const c = await resolveIntegrationClientById(
        adoptionId,
        { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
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
        { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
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
        { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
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

    it("does NOT resolve a custom id belonging to another space (escalation guard)", async () => {
      const customId = await seedCustomClient("custom-client-id", "custom-secret");
      const c = await resolveIntegrationClientById(
        customId,
        { orgId: ctx.orgId, spaceId: "spc_someone_else" },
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
        { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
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
          { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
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
        { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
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
        { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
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
        { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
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
        { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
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
    it("lists nothing for an env-declared platform client nobody adopted", async () => {
      seedSystemClient();
      expect(await listIntegrationClients(scope, INTEGRATION, AUTH_KEY)).toEqual([]);
    });

    it("lists an adopting row with its ref, an opaque fingerprint and no real client id", async () => {
      seedSystemClient();
      const adoptionId = await seedAdoption({ space: true });
      const clients = await listIntegrationClients(scope, INTEGRATION, AUTH_KEY);
      expect(clients).toHaveLength(1);
      expect(clients[0]).toMatchObject({
        client_ref: adoptionId,
        source: "space",
        system_client_ref: SYSTEM_ID,
        available: true,
        is_default: true,
        has_client_secret: true,
      });
      // The real system client_id (a deployment secret) must NEVER leak — the
      // descriptor carries an opaque `sys_` fingerprint instead.
      expect(clients[0]!.client_id).not.toBe("sys-client.apps.googleusercontent.com");
      expect(clients[0]!.client_id).toMatch(/^sys_[0-9a-f]{16}$/);
    });

    it("lists an org adoption to a space as `org`, inherited as the default", async () => {
      seedSystemClient();
      const adoptionId = await seedAdoption({ space: false });
      const clients = await listIntegrationClients(scope, INTEGRATION, AUTH_KEY);
      expect(clients).toHaveLength(1);
      expect(clients[0]).toMatchObject({
        client_ref: adoptionId,
        source: "org",
        system_client_ref: SYSTEM_ID,
        is_default: true,
      });
    });

    it("lists the space's own client as default over an inherited org adoption", async () => {
      seedSystemClient();
      const adoptionId = await seedAdoption({ space: false });
      const customId = await seedCustomClient("org-client", "org-secret");
      const clients = await listIntegrationClients(scope, INTEGRATION, AUTH_KEY);
      expect(clients).toHaveLength(2);
      const custom = clients.find((c) => c.source === "space");
      const adopted = clients.find((c) => c.source === "org");
      expect(custom).toMatchObject({
        client_ref: customId,
        is_default: true,
        client_id: "org-client",
        system_client_ref: null,
      });
      expect(adopted).toMatchObject({ client_ref: adoptionId, is_default: false });
    });

    it("marks an adopting row unavailable, with an empty client_id, once the platform client is gone", async () => {
      seedSystemClient();
      await seedAdoption({ space: true });
      __resetSystemIntegrationsForTest();
      const clients = await listIntegrationClients(scope, INTEGRATION, AUTH_KEY);
      expect(clients).toHaveLength(1);
      expect(clients[0]).toMatchObject({
        available: false,
        client_id: "",
        system_client_ref: SYSTEM_ID,
      });
    });

    it("returns an empty list when neither system nor custom client exists", async () => {
      const clients = await listIntegrationClients(scope, INTEGRATION, AUTH_KEY);
      expect(clients).toEqual([]);
    });

    it("never includes a client secret", async () => {
      seedSystemClient();
      await seedCustomClient("org-client", "org-secret");
      const clients = await listIntegrationClients(scope, INTEGRATION, AUTH_KEY);
      for (const c of clients) {
        expect(Object.keys(c)).not.toContain("client_secret");
        expect(Object.keys(c)).not.toContain("clientSecret");
      }
    });
  });

  describe("setDefaultIntegrationClient (model-provider is_default analogue)", () => {
    async function defaultRef(): Promise<string | undefined> {
      const clients = await listIntegrationClients(scope, INTEGRATION, AUTH_KEY);
      return clients.find((c) => c.is_default)?.client_ref;
    }

    it("makes an adopting row the default by un-flagging the custom one", async () => {
      seedSystemClient();
      const customId = await seedCustomClient("org-client", "org-secret");
      const adoptionId = await seedAdoption({ space: true, isDefault: false });
      expect(await defaultRef()).toBe(customId);
      await setDefaultIntegrationClient(scope, INTEGRATION, AUTH_KEY, adoptionId);
      expect(await defaultRef()).toBe(adoptionId);
    });

    it("flips back to the custom client", async () => {
      seedSystemClient();
      const customId = await seedCustomClient("org-client", "org-secret");
      const adoptionId = await seedAdoption({ space: true, isDefault: false });
      await setDefaultIntegrationClient(scope, INTEGRATION, AUTH_KEY, adoptionId);
      expect(await defaultRef()).toBe(adoptionId);
      await setDefaultIntegrationClient(scope, INTEGRATION, AUTH_KEY, customId);
      expect(await defaultRef()).toBe(customId);
    });

    it("rejects an unknown client ref", async () => {
      seedSystemClient();
      await seedCustomClient("org-client", "org-secret");
      await expect(
        setDefaultIntegrationClient(scope, INTEGRATION, AUTH_KEY, "does-not-exist"),
      ).rejects.toThrow();
    });

    it("refuses a bare platform client id as the default (a row UUID only)", async () => {
      seedSystemClient();
      await seedAdoption({ space: true });
      await expect(
        setDefaultIntegrationClient(scope, INTEGRATION, AUTH_KEY, SYSTEM_ID),
      ).rejects.toMatchObject({ status: 400 });
    });

    it("selecting the inherited org adoption clears the space's own default flag", async () => {
      seedSystemClient();
      const orgAdoptionId = await seedAdoption({ space: false });
      const customId = await seedCustomClient("org-client", "org-secret");
      expect(await defaultRef()).toBe(customId);
      await setDefaultIntegrationClient(scope, INTEGRATION, AUTH_KEY, orgAdoptionId);
      // No own client is flagged: `pickDefault` falls to the space's first row, so the
      // listing still reports one default, but the flag in the DB is cleared.
      const [flagged] = await db
        .select({ id: integrationOauthClients.id })
        .from(integrationOauthClients)
        .where(
          and(
            eq(integrationOauthClients.spaceId, ctx.defaultSpaceId),
            eq(integrationOauthClients.isDefault, true),
          ),
        );
      expect(flagged).toBeUndefined();
    });
  });

  describe("resolveConnectClient honours the default flag", () => {
    function customClient(isDefault: boolean): ResolvedOAuthConnect {
      return {
        spaceClients: [
          {
            id: "11111111-1111-4111-8111-111111111111",
            spaceId: ctx.defaultSpaceId,
            integration_package_id: INTEGRATION,
            auth_key: AUTH_KEY,
            client_id: "org-client-id",
            clientSecret: "org-secret",
            has_client_secret: true,
            token_endpoint_auth_method: null,
            redirect_uri: null,
            isDefault,
            autoProvisioned: false,
            issuer: null,
            secretKeyUnavailable: false,
            system_client_ref: null,
            systemClientUnavailable: false,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
        orgClients: [],
      };
    }

    it("uses the custom client when it is flagged default", () => {
      seedSystemClient("sys-secret");
      const out = resolveConnectClient(
        INTEGRATION,
        AUTH_KEY,
        LOCAL_MANIFEST,
        OAUTH2_AUTH,
        customClient(true),
      );
      expect(out.clientId).toBe("org-client-id");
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

    it("still uses the un-flagged space client: the platform client is no tier of the cascade", () => {
      // Even with the env declaring a client, an un-flagged own client is the pick.
      seedSystemClient("sys-secret");
      const out = resolveConnectClient(
        INTEGRATION,
        AUTH_KEY,
        LOCAL_MANIFEST,
        OAUTH2_AUTH,
        customClient(false),
      );
      expect(out.clientId).toBe("org-client-id");
    });

    it("refuses to connect when the env declares a platform client nobody adopted", () => {
      // No implicit system client: the connect behaves as for "no client".
      seedSystemClient("sys-secret");
      expect(() =>
        resolveConnectClient(INTEGRATION, AUTH_KEY, LOCAL_MANIFEST, OAUTH2_AUTH, {
          spaceClients: [],
          orgClients: [],
        }),
      ).toThrow(/Administrator must register OAuth client credentials/);
    });

    it("names the offered platform client in the refusal, under its own code", () => {
      seedSystemClient("sys-secret");
      let refusal: unknown;
      try {
        resolveConnectClient(INTEGRATION, AUTH_KEY, LOCAL_MANIFEST, OAUTH2_AUTH, {
          spaceClients: [],
          orgClients: [],
        });
      } catch (err) {
        refusal = err;
      }
      expect(refusal).toMatchObject({
        status: 403,
        code: "oauth_client_not_registered",
        extensions: { system_client_refs: [SYSTEM_ID] },
      });
      expect((refusal as Error).message).toContain(`adopting the platform client '${SYSTEM_ID}'`);
    });

    it("offers no platform client when the deployment provides none", () => {
      expect(() =>
        resolveConnectClient(INTEGRATION, AUTH_KEY, LOCAL_MANIFEST, OAUTH2_AUTH, {
          spaceClients: [],
          orgClients: [],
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

    it("still uses the un-flagged custom client when no platform client exists", () => {
      const out = resolveConnectClient(
        INTEGRATION,
        AUTH_KEY,
        LOCAL_MANIFEST,
        OAUTH2_AUTH,
        customClient(false),
      );
      expect(out.clientId).toBe("org-client-id");
    });

    /** Build a ResolvedOAuthConnect carrying N custom clients. */
    function spaceClients(
      specs: Array<{ id: string; clientId: string; isDefault: boolean }>,
    ): ResolvedOAuthConnect {
      return {
        spaceClients: specs.map((s) => ({
          id: s.id,
          spaceId: ctx.defaultSpaceId,
          integration_package_id: INTEGRATION,
          auth_key: AUTH_KEY,
          client_id: s.clientId,
          clientSecret: "secret",
          has_client_secret: true,
          token_endpoint_auth_method: null,
          redirect_uri: null,
          isDefault: s.isDefault,
          autoProvisioned: false,
          issuer: null,
          secretKeyUnavailable: false,
          system_client_ref: null,
          systemClientUnavailable: false,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        })),
        orgClients: [],
      };
    }

    it("picks the flagged-default custom among N", () => {
      const out = resolveConnectClient(
        INTEGRATION,
        AUTH_KEY,
        LOCAL_MANIFEST,
        OAUTH2_AUTH,
        spaceClients([
          { id: "11111111-1111-4111-8111-111111111111", clientId: "a", isDefault: false },
          { id: "22222222-2222-4222-8222-222222222222", clientId: "b", isDefault: true },
        ]),
      );
      expect(out.clientId).toBe("b");
    });
  });

  describe("DB partial-unique invariants", () => {
    it("rejects a second default custom client for the same auth (one-default)", async () => {
      await seedCustomClient("a", "sa", true);
      await expect(seedCustomClient("b", "sb", true)).rejects.toThrow();
    });

    it("allows N custom clients when only one is flagged default", async () => {
      await seedCustomClient("a", "sa", true);
      await seedCustomClient("b", "sb", false);
      await seedCustomClient("c", "sc", false);
      const rows = await db
        .select()
        .from(integrationOauthClients)
        .where(eq(integrationOauthClients.integrationId, INTEGRATION));
      expect(rows).toHaveLength(3);
      expect(rows.filter((r) => r.isDefault)).toHaveLength(1);
    });

    it("rejects a second auto-provisioned client for the same auth (one-auto)", async () => {
      async function seedAuto(clientId: string): Promise<void> {
        await db.insert(integrationOauthClients).values({
          orgId: ctx.orgId,
          spaceId: ctx.defaultSpaceId,
          integrationId: INTEGRATION,
          authKey: AUTH_KEY,
          clientId,
          clientSecretEncrypted: encryptCredentials({ client_secret: "s" }),
          isDefault: false,
          autoProvisioned: true,
        });
      }
      await seedAuto("auto-1");
      // The partial unique idx_ioc_one_auto guarantees DCR find-or-create stays
      // idempotent without the old global UNIQUE.
      await expect(seedAuto("auto-2")).rejects.toThrow();
    });
  });
});
