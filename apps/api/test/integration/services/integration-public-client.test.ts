// SPDX-License-Identifier: Apache-2.0

/**
 * "Public client" as a stored declaration rather than an inference.
 *
 * It used to be derived from an empty `client_secret`: an inference asserted
 * in three comments and enforced nowhere, which paired a manifest-declared
 * `client_secret_post` with a blank secret and put `client_secret=` on the
 * wire. Dropbox answered `invalid_client`; Airtable tolerated the equivalent
 * empty Basic header. `integration_oauth_clients.token_endpoint_auth_method`
 * now records what the admin declared, and the resolvers return that method
 * TOGETHER with the credentials it belongs to, so nothing downstream re-derives
 * it.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { db, truncateAll } from "../../helpers/db.ts";
import { orgSpaceIds } from "../../helpers/connection-shares.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedOAuthClient, seedPackage } from "../../helpers/seed.ts";
import { integrationOauthClients } from "@appstrate/db/schema";
import { eq } from "drizzle-orm";
import {
  createIntegrationOAuthClient,
  updateIntegrationOAuthClient,
  resolveIntegrationClientById,
  encodeClientAuthForStorage,
  listIntegrationClients,
  resolveConnectClient,
  SYSTEM_GOVERNOR,
} from "../../../src/services/oauth-clients.ts";
import { ensureIntegrationOAuthClient } from "../../../src/services/integration-oauth-provisioning.ts";
import { __resetSystemIntegrationsForTest } from "../../../src/services/integration-client-registry.ts";
import type { SpaceScope } from "../../../src/lib/scope.ts";
import type { IntegrationManifest } from "@appstrate/core/integration";
import type { AfpsManifestAuth } from "../../../src/services/integration-manifest-helpers.ts";

const INTEGRATION = "@myorg/probe";
const AUTH_KEY = "primary";

const MANIFEST = {
  type: "integration",
  schema_version: "0.1",
  name: INTEGRATION,
  version: "1.0.0",
  display_name: "Probe",
  source: { kind: "none" },
  auths: {
    [AUTH_KEY]: {
      type: "oauth2",
      authorization_endpoint: "https://idp.example.com/authorize",
      token_endpoint: "https://idp.example.com/token",
      token_endpoint_auth_method: "client_secret_post",
      required_scopes: ["read"],
      authorized_uris: ["https://api.example.com/**"],
      delivery: { http: { in: "header", name: "Authorization", value: "{$credential.token}" } },
    },
  },
} as unknown as IntegrationManifest;

/** The manifest's auth, as `OAuth2Strategy.begin` hands it to the resolver. */
const OAUTH2_AUTH = {
  type: "oauth2",
  authorization_endpoint: "https://idp.example.com/authorize",
  token_endpoint: "https://idp.example.com/token",
  token_endpoint_auth_method: "client_secret_post",
} as AfpsManifestAuth;

/**
 * The same auth declaring `token_endpoint_auth_method: "none"` — the
 * declaration that made `assertClientAuthCoherent` return early, so an
 * unreadable confidential client used to go out on the wire as a PUBLIC one.
 */
const PUBLIC_AUTH = {
  type: "oauth2",
  authorization_endpoint: "https://idp.example.com/authorize",
  token_endpoint: "https://idp.example.com/token",
  token_endpoint_auth_method: "none",
} as AfpsManifestAuth;

/** A caller holding every configure permission: governance is not what these tests are about. */
const GOVERNOR = { configuresOrg: true, configuresSpace: () => true };

describe("public OAuth client is declared, not inferred", () => {
  let ctx: TestContext;
  let scope: SpaceScope;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "myorg" });
    scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    await seedPackage({
      id: INTEGRATION,
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: MANIFEST,
    });
    __resetSystemIntegrationsForTest();
  });

  afterEach(() => __resetSystemIntegrationsForTest());

  async function storedRow(id: string) {
    const [row] = await db
      .select()
      .from(integrationOauthClients)
      .where(eq(integrationOauthClients.id, id));
    return row!;
  }

  /**
   * A row holding a secret nobody can read — structurally a ciphertext (so the
   * biconditional CHECK accepts it) but not one this key opens. The state a
   * rotated `CONNECTION_ENCRYPTION_KEY` leaves behind.
   */
  function seedUnreadableRow(clientId = "corrupt-cid"): Promise<string> {
    return seedOAuthClient({
      orgId: ctx.orgId,
      integrationId: INTEGRATION,
      authKey: AUTH_KEY,
      clientId,
      clientSecretEncrypted: "v1.notarealkid.bm90LWEtcmVhbC1jaXBoZXJ0ZXh0",
      isDefault: true,
    });
  }

  /**
   * The real connect-time client resolution — the same two calls
   * `OAuth2Strategy.begin` makes before it builds the authorize redirect. A
   * throw here is a failure the user never sees as a provider consent screen.
   */
  async function resolveForConnect(auth: AfpsManifestAuth = OAUTH2_AUTH) {
    const resolved = await ensureIntegrationOAuthClient(
      scope,
      INTEGRATION,
      AUTH_KEY,
      MANIFEST,
      auth,
    );
    return resolveConnectClient(INTEGRATION, AUTH_KEY, MANIFEST, auth, resolved);
  }

  /** What the token exchange reads back from the `clientRef` the connect flow pinned. */
  function credentialsOf(clientRef: string) {
    return resolveIntegrationClientById(
      clientRef,
      { orgId: ctx.orgId },
      INTEGRATION,
      AUTH_KEY,
      "client_secret_post",
    );
  }

  describe("encodeClientAuthForStorage writes both halves together", () => {
    // The last inference, now closed. A blank secret with NO method declared
    // used to be read as the RFC 7591 §3.2.1 registration answer and stored as
    // public. Every production path declares the method now — the admin routes
    // refuse a missing secret unless `"none"` is sent, and auto-DCR declares
    // `"none"` itself after reading the authorization server's own
    // `token_endpoint_auth_method` — so this is a chokepoint for future direct
    // callers rather than a live path.
    //
    // Deleting the guard instead of throwing would be worse: the fall-through
    // writes a NULL method beside a ciphertext over an empty secret — a row
    // `ioc_public_iff_no_secret` accepts (it cannot see through ciphertext) and
    // that nothing downstream can read as public, so the connection it backs
    // would only fail at the token endpoint.
    it("throws when a blank secret arrives with no declared method", () => {
      expect(() => encodeClientAuthForStorage({ clientSecret: "" })).toThrow(
        /no token_endpoint_auth_method/,
      );
    });

    // The inference this whole file exists to remove, in its last hiding place:
    // `secret.length === 0` used to WIN over the caller's declaration, so a
    // caller stating `client_secret_basic` and supplying no secret got a public
    // client written to the row — and a token endpoint answering HTTP 400 much
    // later. Defence in depth for the callers that bypass the route schema.
    it("throws when a secret-based method is declared with an empty secret", () => {
      expect(() =>
        encodeClientAuthForStorage({
          clientSecret: "",
          tokenEndpointAuthMethod: "client_secret_basic",
        }),
      ).toThrow(/requires a client_secret/);
    });

    it("keeps a confidential client undeclared so the manifest decides", () => {
      const out = encodeClientAuthForStorage({ clientSecret: "shh" })!;
      expect(out.tokenEndpointAuthMethod).toBeNull();
      expect(out.clientSecretEncrypted.length).toBeGreaterThan(0);
    });

    // The distinction that stops a rotation from destroying a credential: an
    // ABSENT secret field is not the same statement as an empty one. Rotation
    // submits an empty input when the admin only meant to change the redirect
    // URI, and that keystroke-free edit used to clear the secret AND flip the
    // client public.
    it("preserves the stored pair when no secret field was submitted", () => {
      expect(encodeClientAuthForStorage({})).toBeNull();
    });

    it("still declares public when 'none' is explicit and no secret is sent", () => {
      expect(encodeClientAuthForStorage({ tokenEndpointAuthMethod: "none" })).toEqual({
        tokenEndpointAuthMethod: "none",
        clientSecretEncrypted: "",
      });
    });
  });

  describe("createIntegrationOAuthClient", () => {
    it("stores 'none' and NO ciphertext for a declared public client", async () => {
      const client = await createIntegrationOAuthClient(
        scope,
        INTEGRATION,
        AUTH_KEY,
        {
          clientId: "cid",
          clientSecret: "",
          tokenEndpointAuthMethod: "none",
        },
        { governor: SYSTEM_GOVERNOR },
      );
      const row = await storedRow(client.id);
      expect(row.tokenEndpointAuthMethod).toBe("none");
      expect(row.clientSecretEncrypted).toBe("");
      expect(client.has_client_secret).toBe(false);
      expect(client.token_endpoint_auth_method).toBe("none");
    });

    it("leaves a confidential client undeclared", async () => {
      const client = await createIntegrationOAuthClient(
        scope,
        INTEGRATION,
        AUTH_KEY,
        {
          clientId: "cid",
          clientSecret: "shh",
        },
        { governor: SYSTEM_GOVERNOR },
      );
      const row = await storedRow(client.id);
      expect(row.tokenEndpointAuthMethod).toBeNull();
      expect(row.clientSecretEncrypted.length).toBeGreaterThan(0);
      expect(client.token_endpoint_auth_method).toBeNull();
    });
  });

  describe("resolveIntegrationClientById returns a coherent pair", () => {
    it("a declared public client comes back as 'none' with no secret", async () => {
      const client = await createIntegrationOAuthClient(
        scope,
        INTEGRATION,
        AUTH_KEY,
        {
          clientId: "cid",
          clientSecret: "",
          tokenEndpointAuthMethod: "none",
        },
        { governor: SYSTEM_GOVERNOR },
      );
      // The manifest says client_secret_post; the client's own declaration wins.
      const resolved = await resolveIntegrationClientById(
        client.id,
        { orgId: ctx.orgId },
        INTEGRATION,
        AUTH_KEY,
        "client_secret_post",
      );
      expect(resolved).toEqual({
        clientId: "cid",
        clientSecret: "",
        tokenEndpointAuthMethod: "none",
        registeredAt: { issuer: null, tokenOrigin: "https://idp.example.com" },
      });
    });

    it("a confidential client falls through to the manifest's method", async () => {
      const client = await createIntegrationOAuthClient(
        scope,
        INTEGRATION,
        AUTH_KEY,
        {
          clientId: "cid",
          clientSecret: "shh",
        },
        { governor: SYSTEM_GOVERNOR },
      );
      const resolved = await resolveIntegrationClientById(
        client.id,
        { orgId: ctx.orgId },
        INTEGRATION,
        AUTH_KEY,
        "client_secret_post",
      );
      expect(resolved).toEqual({
        clientId: "cid",
        clientSecret: "shh",
        tokenEndpointAuthMethod: "client_secret_post",
        registeredAt: { issuer: null, tokenOrigin: "https://idp.example.com" },
      });
    });
  });

  describe("rotation never destroys a credential it was not asked to change", () => {
    // Found by an adversarial review: the rotate form initialises the secret
    // input EMPTY, so an admin changing only the redirect URI submitted `""`.
    // Read as "declare public", that cleared the stored secret and flipped a
    // confidential client to public — silently.
    it("preserves the stored secret when the field is not submitted", async () => {
      const created = await createIntegrationOAuthClient(
        scope,
        INTEGRATION,
        AUTH_KEY,
        {
          clientId: "cid",
          clientSecret: "shh",
        },
        { governor: SYSTEM_GOVERNOR },
      );
      const { client: rotated } = await updateIntegrationOAuthClient(
        scope.orgId,
        INTEGRATION,
        created.id,
        { redirectUri: "https://example.com/cb" },
        SYSTEM_GOVERNOR,
        await orgSpaceIds(scope.orgId),
      );
      expect(rotated.has_client_secret).toBe(true);
      expect(rotated.token_endpoint_auth_method).toBeNull();
      const row = await storedRow(created.id);
      expect(row.clientSecretEncrypted.length).toBeGreaterThan(0);
      expect(row.redirectUri).toBe("https://example.com/cb");
    });

    it("still lets an explicit public declaration clear it", async () => {
      const created = await createIntegrationOAuthClient(
        scope,
        INTEGRATION,
        AUTH_KEY,
        {
          clientId: "cid",
          clientSecret: "shh",
        },
        { governor: SYSTEM_GOVERNOR },
      );
      const { client: rotated } = await updateIntegrationOAuthClient(
        scope.orgId,
        INTEGRATION,
        created.id,
        { tokenEndpointAuthMethod: "none" },
        SYSTEM_GOVERNOR,
        await orgSpaceIds(scope.orgId),
      );
      expect(rotated.has_client_secret).toBe(false);
      expect(rotated.token_endpoint_auth_method).toBe("none");
      expect((await storedRow(created.id)).clientSecretEncrypted).toBe("");
    });

    // The residual hole on the other side of the preserve sentinel: an ABSENT
    // secret next to an explicitly declared secret-based method is a change
    // request, not a preserve. It used to return the sentinel, skip both
    // columns and answer 200 — the admin saw success on a row that never moved.
    it("applies a declared method against the stored secret when none is re-typed", async () => {
      const created = await createIntegrationOAuthClient(
        scope,
        INTEGRATION,
        AUTH_KEY,
        {
          clientId: "cid",
          clientSecret: "shh",
        },
        { governor: SYSTEM_GOVERNOR },
      );
      const before = (await storedRow(created.id)).clientSecretEncrypted;
      const { client: updated } = await updateIntegrationOAuthClient(
        scope.orgId,
        INTEGRATION,
        created.id,
        { tokenEndpointAuthMethod: "client_secret_basic" },
        SYSTEM_GOVERNOR,
        await orgSpaceIds(scope.orgId),
      );
      expect(updated.token_endpoint_auth_method).toBe("client_secret_basic");
      expect(updated.has_client_secret).toBe(true);
      const row = await storedRow(created.id);
      expect(row.tokenEndpointAuthMethod).toBe("client_secret_basic");
      // Changing the TRANSPORT must not re-encrypt or disturb the credential.
      expect(row.clientSecretEncrypted).toBe(before);
    });

    // The UI's edit form sends a new secret with no method: that rotates the
    // credential, it must not reset a `client_secret_post` client to the default.
    it("keeps the stored method when a new secret arrives without one", async () => {
      const created = await createIntegrationOAuthClient(
        scope,
        INTEGRATION,
        AUTH_KEY,
        {
          clientId: "cid",
          clientSecret: "shh",
          tokenEndpointAuthMethod: "client_secret_post",
        },
        { governor: SYSTEM_GOVERNOR },
      );
      const { client: updated } = await updateIntegrationOAuthClient(
        scope.orgId,
        INTEGRATION,
        created.id,
        { clientSecret: "new-secret" },
        SYSTEM_GOVERNOR,
        await orgSpaceIds(scope.orgId),
      );
      expect(updated.token_endpoint_auth_method).toBe("client_secret_post");
      expect(updated.clientSecret).toBe("new-secret");
    });

    it("a public client given a secret without a method stops being public", async () => {
      const created = await createIntegrationOAuthClient(
        scope,
        INTEGRATION,
        AUTH_KEY,
        {
          clientId: "cid",
          clientSecret: "",
          tokenEndpointAuthMethod: "none",
        },
        { governor: SYSTEM_GOVERNOR },
      );
      const { client: updated } = await updateIntegrationOAuthClient(
        scope.orgId,
        INTEGRATION,
        created.id,
        { clientSecret: "shh" },
        SYSTEM_GOVERNOR,
        await orgSpaceIds(scope.orgId),
      );
      expect(updated.token_endpoint_auth_method).toBeNull();
      expect(updated.has_client_secret).toBe(true);
    });

    it("refuses to make a public client confidential without a secret", async () => {
      const created = await createIntegrationOAuthClient(
        scope,
        INTEGRATION,
        AUTH_KEY,
        {
          clientId: "cid",
          clientSecret: "",
          tokenEndpointAuthMethod: "none",
        },
        { governor: SYSTEM_GOVERNOR },
      );
      await expect(
        updateIntegrationOAuthClient(
          scope.orgId,
          INTEGRATION,
          created.id,
          {
            tokenEndpointAuthMethod: "client_secret_post",
          },
          SYSTEM_GOVERNOR,
          await orgSpaceIds(scope.orgId),
        ),
      ).rejects.toThrow(/Send the client_secret together with the method/);
      // Refused, not half-applied.
      const row = await storedRow(created.id);
      expect(row.tokenEndpointAuthMethod).toBe("none");
      expect(row.clientSecretEncrypted).toBe("");
    });
  });

  /**
   * A client that cannot produce a correct token request is refused at
   * RESOLUTION, before `OAuth2Strategy.begin` builds the authorize redirect —
   * not after the user has consented at the provider. The admin list keeps
   * rendering the same row, because the admin has to see it to fix it.
   */
  describe("the connect path refuses an unusable client before any redirect", () => {
    it("refuses an unreadable ciphertext, naming the key and the re-registration", async () => {
      await seedUnreadableRow();
      await expect(resolveForConnect()).rejects.toThrow(/cannot be decrypted/);
      await expect(resolveForConnect()).rejects.toThrow(/CONNECTION_ENCRYPTION_KEY/);
      await expect(resolveForConnect()).rejects.toThrow(/re-register the client/);
      // The other half of the contract — the admin list still rendering this
      // row, marked — has its own test ("never reports an unreadable ciphertext
      // as a public client") below.
    });

    // The silent downgrade: with the manifest declaring `"none"`,
    // `assertClientAuthCoherent` returned early and the exchange went out as a
    // PUBLIC client — a confidential client substituted, which is the exact
    // thing `token_endpoint_auth_method` was added to make impossible.
    it("refuses an unreadable ciphertext even when the manifest declares 'none'", async () => {
      await seedUnreadableRow();
      await expect(resolveForConnect(PUBLIC_AUTH)).rejects.toThrow(/cannot be decrypted/);
    });

    it("still resolves a healthy confidential client", async () => {
      await createIntegrationOAuthClient(
        scope,
        INTEGRATION,
        AUTH_KEY,
        {
          clientId: "cid",
          clientSecret: "shh",
        },
        { governor: SYSTEM_GOVERNOR },
      );
      const out = await resolveForConnect();
      expect(out.clientId).toBe("cid");
      expect((await credentialsOf(out.clientRef))?.clientSecret).toBe("shh");
    });

    it("still resolves a declared public client", async () => {
      await createIntegrationOAuthClient(
        scope,
        INTEGRATION,
        AUTH_KEY,
        {
          clientId: "cid",
          clientSecret: "",
          tokenEndpointAuthMethod: "none",
        },
        { governor: SYSTEM_GOVERNOR },
      );
      const out = await resolveForConnect();
      expect(await credentialsOf(out.clientRef)).toMatchObject({
        clientSecret: "",
        tokenEndpointAuthMethod: "none",
      });
    });
  });

  // Also from the review: `projectClientWithSecret` swallowed a decryption
  // failure into an empty secret, which used to be read back as a public
  // client — handing the connect flow an empty credential for a row that
  // actually holds a secret nobody can read. `has_client_secret` is the column,
  // not the decrypt result, so the projection keeps the two apart.
  it("never reports an unreadable ciphertext as a public client", async () => {
    const id = await seedUnreadableRow();
    const { clients } = await listIntegrationClients(
      scope,
      INTEGRATION,
      AUTH_KEY,
      GOVERNOR,
      new Set<string>(),
    );
    const custom = clients.find((c) => c.client_ref === id);
    expect(custom?.token_endpoint_auth_method).toBeNull();
    expect(custom?.has_client_secret).toBe(true);
  });

  it("surfaces the declaration in the client list the UI reads", async () => {
    await createIntegrationOAuthClient(
      scope,
      INTEGRATION,
      AUTH_KEY,
      {
        clientId: "cid",
        clientSecret: "",
        tokenEndpointAuthMethod: "none",
      },
      { governor: SYSTEM_GOVERNOR },
    );
    const { clients } = await listIntegrationClients(
      scope,
      INTEGRATION,
      AUTH_KEY,
      GOVERNOR,
      new Set<string>(),
    );
    const custom = clients.find((c) => c.client_id === "cid");
    expect(custom?.token_endpoint_auth_method).toBe("none");
    // The checkbox reads the declaration; `has_client_secret` alone could not
    // distinguish this from a confidential client whose secret was not re-typed.
    expect(custom?.has_client_secret).toBe(false);
  });
});
