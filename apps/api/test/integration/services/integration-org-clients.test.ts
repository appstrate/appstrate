// SPDX-License-Identifier: Apache-2.0

/**
 * Org-level integration OAuth clients (issue #1264): a client row with
 * `space_id IS NULL` is inherited by every space of its org. Resolution is
 * space > org — connect, both client lists, set-default and refresh by id all read
 * the same cascade. A platform client (`SYSTEM_INTEGRATIONS`) is no tier of it: it
 * only enters through an ADOPTING row, which is an ordinary client of its tier.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { eq } from "drizzle-orm";
import { db, truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedEndUser, seedPackage, seedSpace } from "../../helpers/seed.ts";
import { encryptCredentials } from "@appstrate/connect";
import {
  integrationConnectionShares,
  integrationConnections,
  integrationOauthClients,
  packages,
} from "@appstrate/db/schema";
import { seedShares } from "../../helpers/connection-shares.ts";
import {
  adoptSystemIntegrationClient,
  createIntegrationOAuthClient,
  deleteIntegrationOAuthClient,
  getIntegrationAuthStatuses,
  listIntegrationClients,
  promoteIntegrationOAuthClient,
  resolveConnectClient,
  resolveIntegrationClientById,
  setDefaultIntegrationClient,
  updateIntegrationOAuthClient,
} from "../../../src/services/integration-connections.ts";
import { ensureIntegrationOAuthClient } from "../../../src/services/integration-oauth-provisioning.ts";
import {
  isAuthConnectable,
  readOAuthClientRegistrations,
} from "../../../src/services/reconnect-methods.ts";
import type { ConnectionCaller } from "../../../src/services/connection-reach.ts";
import { testCaller } from "../../helpers/connection-shares.ts";
import {
  initSystemIntegrations,
  __resetSystemIntegrationsForTest,
} from "../../../src/services/integration-client-registry.ts";
import type { OrgScope, SpaceScope } from "../../../src/lib/scope.ts";
import type { IntegrationManifest } from "@appstrate/core/integration";
import type { AfpsManifestAuth } from "../../../src/services/integration-manifest-helpers.ts";

const INTEGRATION = "@myorg/probe";
const REMOTE = "@myorg/remote-mcp";
const AUTH_KEY = "primary";
const SYSTEM_ID = "probe-system";
const SYSTEM_ID_2 = "probe-system-2";

const DELIVERY = { http: { in: "header", name: "Authorization", value: "{$credential.token}" } };

const OAUTH2_AUTH = {
  type: "oauth2",
  authorization_endpoint: "https://idp.example.com/authorize",
  token_endpoint: "https://idp.example.com/token",
  token_endpoint_auth_method: "client_secret_post",
  required_scopes: ["read"],
  authorized_uris: ["https://api.example.com/**"],
  delivery: DELIVERY,
} as unknown as AfpsManifestAuth;

function probeManifest(name: string): IntegrationManifest {
  return {
    type: "integration",
    schema_version: "0.1",
    name,
    version: "1.0.0",
    display_name: "Probe",
    source: { kind: "none" },
    auths: {
      [AUTH_KEY]: OAUTH2_AUTH,
      key: {
        type: "api_key",
        authorized_uris: ["https://api.example.com/**"],
        credentials: { schema: { type: "object", properties: { api_key: { type: "string" } } } },
        delivery: DELIVERY,
      },
    },
  } as unknown as IntegrationManifest;
}

const REMOTE_MANIFEST = {
  type: "integration",
  schema_version: "0.1",
  name: REMOTE,
  version: "1.0.0",
  display_name: "Remote MCP",
  description: "Remote MCP integration with MCP-spec auto-DCR",
  source: {
    kind: "remote",
    remote: { url: "https://mcp.invalid/mcp", transport: "streamable-http" },
  },
  auths: {
    oauth: {
      type: "oauth2",
      issuer: "https://mcp.invalid",
      token_endpoint_auth_method: "none",
      required_scopes: ["read"],
      authorized_uris: ["https://mcp.invalid/**"],
      delivery: DELIVERY,
    },
  },
} as unknown as IntegrationManifest;

describe("org-level integration OAuth clients", () => {
  let ctx: TestContext;
  let other: TestContext;
  let org: OrgScope;
  let spaceA: SpaceScope;
  let spaceB: SpaceScope;
  let otherSpace: SpaceScope;

  beforeEach(async () => {
    await truncateAll();
    __resetSystemIntegrationsForTest();
    ctx = await createTestContext({ orgSlug: "myorg" });
    other = await createTestContext({ orgSlug: "other" });
    org = { orgId: ctx.orgId };
    spaceA = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    const b = await seedSpace({ orgId: ctx.orgId, name: "B" });
    spaceB = { orgId: ctx.orgId, spaceId: b.id };
    otherSpace = { orgId: other.orgId, spaceId: other.defaultSpaceId };
    for (const [id, orgId, manifest] of [
      [INTEGRATION, ctx.orgId, probeManifest(INTEGRATION)],
      [REMOTE, ctx.orgId, REMOTE_MANIFEST],
      ["@other/probe", other.orgId, probeManifest("@other/probe")],
    ] as const) {
      await seedPackage({
        id,
        orgId,
        type: "integration",
        source: "local",
        draftManifest: manifest,
      });
    }
  });

  afterEach(() => __resetSystemIntegrationsForTest());

  /** Insert a client row directly: `spaceId: null` = org row. Returns its id. */
  async function seedClient(opts: {
    spaceId: string | null;
    clientId: string;
    isDefault?: boolean;
    orgId?: string;
    autoProvisioned?: boolean;
  }): Promise<string> {
    const [row] = await db
      .insert(integrationOauthClients)
      .values({
        orgId: opts.orgId ?? ctx.orgId,
        spaceId: opts.spaceId,
        integrationId: INTEGRATION,
        authKey: AUTH_KEY,
        clientId: opts.clientId,
        clientSecretEncrypted: encryptCredentials({ client_secret: `${opts.clientId}-secret` }),
        isDefault: opts.isDefault ?? false,
        autoProvisioned: opts.autoProvisioned ?? false,
      })
      .returning({ id: integrationOauthClients.id });
    return row!.id;
  }

  /** Register the system client (and a second one, `probe-system-2`, when asked). */
  function seedSystemClient(withSecond = false): void {
    const clients = [
      { id: SYSTEM_ID, auth_key: AUTH_KEY, client_id: "sys-client", client_secret: "sys" },
    ];
    if (withSecond) {
      clients.push({
        id: SYSTEM_ID_2,
        auth_key: AUTH_KEY,
        client_id: "sys-2",
        client_secret: "s2",
      });
    }
    initSystemIntegrations([{ id: INTEGRATION, clients }]);
  }

  /** Insert a row adopting platform client `ref` for the tier (`spaceId: null` = org). Returns its id. */
  async function seedAdoption(opts: {
    spaceId: string | null;
    isDefault?: boolean;
    ref?: string;
  }): Promise<string> {
    const [row] = await db
      .insert(integrationOauthClients)
      .values({
        orgId: ctx.orgId,
        spaceId: opts.spaceId,
        integrationId: INTEGRATION,
        authKey: AUTH_KEY,
        clientId: "",
        clientSecretEncrypted: "",
        systemClientRef: opts.ref ?? SYSTEM_ID,
        isDefault: opts.isDefault ?? false,
      })
      .returning({ id: integrationOauthClients.id });
    return row!.id;
  }

  /** The client a new connection in `scope` would use (the real connect path). */
  async function connectClientId(scope: SpaceScope): Promise<string> {
    const manifest = probeManifest(INTEGRATION);
    const resolved = await ensureIntegrationOAuthClient(
      scope,
      INTEGRATION,
      AUTH_KEY,
      manifest,
      OAUTH2_AUTH,
    );
    return resolveConnectClient(INTEGRATION, AUTH_KEY, manifest, OAUTH2_AUTH, resolved).clientId;
  }

  /** The list reader of a member of the org acting from `spaceA` (a session, no governance). */
  function memberReader(): ConnectionCaller {
    return testCaller(
      { kind: "person", binding: null, actor: { type: "user", id: ctx.user.id } },
      { spaceId: spaceA.spaceId },
    );
  }

  /** A connection row: `spaceId: null` = org scope. Returns its id. */
  async function seedConnection(opts: {
    spaceId: string | null;
    clientRef: string;
    userId?: string;
    endUserId?: string;
    orgId?: string;
    originSpaceId?: string;
    sharedSpaceIds?: string[];
    label?: string;
  }): Promise<string> {
    const [row] = await db
      .insert(integrationConnections)
      .values({
        integrationId: INTEGRATION,
        authKey: AUTH_KEY,
        accountId: `acct-${crypto.randomUUID()}`,
        label: opts.label ?? "Connexion 1",
        orgId: opts.orgId ?? ctx.orgId,
        spaceId: opts.spaceId,
        originSpaceId: opts.originSpaceId ?? null,
        userId: opts.userId ?? null,
        endUserId: opts.endUserId ?? null,
        credentialsEncrypted: "enc",
        clientRef: opts.clientRef,
      })
      .returning({ id: integrationConnections.id });
    await seedShares(row!.id, opts.sharedSpaceIds ?? []);
    return row!.id;
  }

  describe("connect cascade", () => {
    it("a space with no client of its own connects with the org default", async () => {
      seedSystemClient();
      await seedClient({ spaceId: null, clientId: "org-default", isDefault: true });
      expect(await connectClientId(spaceA)).toBe("org-default");
      expect(await connectClientId(spaceB)).toBe("org-default");
    });

    it("a flagged space client overrides the org default", async () => {
      await seedClient({ spaceId: null, clientId: "org-default", isDefault: true });
      await seedClient({ spaceId: spaceA.spaceId, clientId: "space-a", isDefault: true });
      expect(await connectClientId(spaceA)).toBe("space-a");
      expect(await connectClientId(spaceB)).toBe("org-default");
    });

    it("the org default beats unflagged space clients", async () => {
      await seedClient({ spaceId: spaceA.spaceId, clientId: "space-a" });
      await seedClient({ spaceId: null, clientId: "org-default", isDefault: true });
      expect(await connectClientId(spaceA)).toBe("org-default");
    });

    it("unflagged clients rank space first, then org; a declared platform client changes nothing", async () => {
      await seedClient({ spaceId: null, clientId: "org-unflagged" });
      expect(await connectClientId(spaceA)).toBe("org-unflagged");
      await seedClient({ spaceId: spaceA.spaceId, clientId: "space-unflagged" });
      expect(await connectClientId(spaceA)).toBe("space-unflagged");
      // The env declares a platform client nobody adopted: no tier of the cascade.
      seedSystemClient();
      expect(await connectClientId(spaceA)).toBe("space-unflagged");
    });

    it("a platform client nobody adopted is not connectable (refused as for no client)", async () => {
      seedSystemClient();
      await expect(connectClientId(spaceA)).rejects.toMatchObject({ status: 403 });
    });

    it("an org adoption is inherited by the spaces: they connect with the PLATFORM client_id", async () => {
      seedSystemClient();
      await seedAdoption({ spaceId: null, isDefault: true });
      expect(await connectClientId(spaceA)).toBe("sys-client");
      expect(await connectClientId(spaceB)).toBe("sys-client");
      // A flagged space client still overrides the inherited org adoption.
      await seedClient({ spaceId: spaceA.spaceId, clientId: "space-a", isDefault: true });
      expect(await connectClientId(spaceA)).toBe("space-a");
      expect(await connectClientId(spaceB)).toBe("sys-client");
    });

    it("an org adoption does not reach another org", async () => {
      seedSystemClient();
      await seedAdoption({ spaceId: null, isDefault: true });
      await expect(connectClientId(otherSpace)).rejects.toMatchObject({ status: 403 });
    });

    it("never inherits another org's org clients", async () => {
      await seedClient({ spaceId: null, clientId: "org-default", isDefault: true });
      await expect(connectClientId(otherSpace)).rejects.toMatchObject({ status: 403 });
    });
  });

  describe("refresh by client_ref", () => {
    it("resolves an org client from every space of the org", async () => {
      const id = await seedClient({ spaceId: null, clientId: "org-client", isDefault: true });
      for (const scope of [spaceA, spaceB]) {
        const c = await resolveIntegrationClientById(id, scope, INTEGRATION, AUTH_KEY, undefined);
        expect(c).toMatchObject({ clientId: "org-client", clientSecret: "org-client-secret" });
      }
    });

    it("does not resolve an org client from a space of another org", async () => {
      const id = await seedClient({ spaceId: null, clientId: "org-client", isDefault: true });
      expect(
        await resolveIntegrationClientById(id, otherSpace, INTEGRATION, AUTH_KEY, undefined),
      ).toBeNull();
    });
  });

  describe("refresh by client_ref: the connection's scope picks the tiers", () => {
    const resolveFor = (id: string, scope: { orgId: string; spaceId: string | null }) =>
      resolveIntegrationClientById(id, scope, INTEGRATION, AUTH_KEY, undefined);
    const orgLevel = () => ({ orgId: ctx.orgId, spaceId: null });

    it("an org-level connection resolves the org client, and no client of a space or another org", async () => {
      const orgClient = await seedClient({ spaceId: null, clientId: "org-client" });
      const spaceClient = await seedClient({ spaceId: spaceA.spaceId, clientId: "space-a" });
      expect(await resolveFor(orgClient, orgLevel())).toMatchObject({ clientId: "org-client" });
      expect(await resolveFor(spaceClient, orgLevel())).toBeNull();
      const foreign = await seedClient({ spaceId: null, clientId: "foreign", orgId: other.orgId });
      expect(await resolveFor(foreign, orgLevel())).toBeNull();
    });

    it("a space connection resolves its own space's client, not another space's", async () => {
      const clientA = await seedClient({ spaceId: spaceA.spaceId, clientId: "space-a" });
      const clientB = await seedClient({ spaceId: spaceB.spaceId, clientId: "space-b" });
      expect(await resolveFor(clientA, spaceA)).toMatchObject({ clientId: "space-a" });
      expect(await resolveFor(clientB, spaceA)).toBeNull();
      expect(await resolveFor(clientA, spaceB)).toBeNull();
    });
  });

  describe("lists", () => {
    const rows = (clients: Awaited<ReturnType<typeof listIntegrationClients>>) =>
      clients.map((c) => [c.client_ref, c.source, c.is_default]);

    it("org list: the org's own clients and adoptions only, inheriting nothing", async () => {
      seedSystemClient(true);
      // Declared but unadopted: nothing is listed.
      expect(rows(await listIntegrationClients(org, INTEGRATION, AUTH_KEY))).toEqual([]);
      const orgRow = await seedClient({ spaceId: null, clientId: "org-client", isDefault: true });
      const adopted = await seedAdoption({ spaceId: null });
      await seedClient({ spaceId: spaceA.spaceId, clientId: "space-a", isDefault: true });
      expect(rows(await listIntegrationClients(org, INTEGRATION, AUTH_KEY))).toEqual([
        [orgRow, "org", true],
        [adopted, "org", false],
      ]);
    });

    it("space list: the inherited org default, then the space's own clients", async () => {
      seedSystemClient();
      const orgDefault = await seedClient({ spaceId: null, clientId: "org-d", isDefault: true });
      await seedClient({ spaceId: null, clientId: "org-o" });
      const own = await seedClient({
        spaceId: spaceA.spaceId,
        clientId: "space-a",
        isDefault: true,
      });
      expect(rows(await listIntegrationClients(spaceA, INTEGRATION, AUTH_KEY))).toEqual([
        [orgDefault, "org", false],
        [own, "space", true],
      ]);
      expect(rows(await listIntegrationClients(spaceB, INTEGRATION, AUTH_KEY))).toEqual([
        [orgDefault, "org", true],
      ]);
    });

    it("space list: an unflagged own client is not listed twice as the inherited default", async () => {
      const own = await seedClient({ spaceId: spaceA.spaceId, clientId: "space-a" });
      await seedClient({ spaceId: null, clientId: "org-o" });
      expect(rows(await listIntegrationClients(spaceA, INTEGRATION, AUTH_KEY))).toEqual([
        [own, "space", true],
      ]);
    });
  });

  describe("set default", () => {
    async function spaceDefault(): Promise<string | undefined> {
      const clients = await listIntegrationClients(spaceA, INTEGRATION, AUTH_KEY);
      return clients.find((c) => c.is_default)?.client_ref;
    }

    it("space tier: selecting the inherited default clears the space flags", async () => {
      const orgDefault = await seedClient({ spaceId: null, clientId: "org-d", isDefault: true });
      const own = await seedClient({
        spaceId: spaceA.spaceId,
        clientId: "space-a",
        isDefault: true,
      });
      expect(await spaceDefault()).toBe(own);
      await setDefaultIntegrationClient(spaceA, INTEGRATION, AUTH_KEY, orgDefault);
      expect(await spaceDefault()).toBe(orgDefault);
      await setDefaultIntegrationClient(spaceA, INTEGRATION, AUTH_KEY, own);
      expect(await spaceDefault()).toBe(own);
    });

    it("space tier: an org client that is not the inherited default is a 400", async () => {
      seedSystemClient();
      const adoption = await seedAdoption({ spaceId: null, isDefault: true });
      const orgOther = await seedClient({ spaceId: null, clientId: "org-o" });
      await seedClient({ spaceId: spaceA.spaceId, clientId: "space-a", isDefault: true });
      // Inherited default is the org's adoption.
      await expect(
        setDefaultIntegrationClient(spaceA, INTEGRATION, AUTH_KEY, orgOther),
      ).rejects.toMatchObject({ status: 400 });
      await setDefaultIntegrationClient(spaceA, INTEGRATION, AUTH_KEY, adoption);
      expect(await spaceDefault()).toBe(adoption);
    });

    it("space tier: a space with no own client selects the org default it inherits, writing no flag", async () => {
      seedSystemClient();
      const adoption = await seedAdoption({ spaceId: null, isDefault: true });
      await setDefaultIntegrationClient(spaceA, INTEGRATION, AUTH_KEY, adoption);
      expect(await spaceDefault()).toBe(adoption);
      const flagged = await db
        .select({ id: integrationOauthClients.id })
        .from(integrationOauthClients)
        .where(eq(integrationOauthClients.spaceId, spaceA.spaceId));
      expect(flagged).toEqual([]);
    });

    it("space tier: the inherited org default is refused 409 while its platform client is absent from the deployment", async () => {
      seedSystemClient();
      const adoption = await seedAdoption({ spaceId: null, isDefault: true });
      __resetSystemIntegrationsForTest();
      await expect(
        setDefaultIntegrationClient(spaceA, INTEGRATION, AUTH_KEY, adoption),
      ).rejects.toMatchObject({ status: 409, code: "system_client_unavailable" });
    });

    it("org tier: flags an org client; an org adoption can take the default too", async () => {
      seedSystemClient();
      const first = (
        await createIntegrationOAuthClient(org, INTEGRATION, AUTH_KEY, {
          clientId: "org-1",
          clientSecret: "s1",
        })
      ).id;
      const second = (
        await createIntegrationOAuthClient(org, INTEGRATION, AUTH_KEY, {
          clientId: "org-2",
          clientSecret: "s2",
        })
      ).id;
      const adopted = (await adoptSystemIntegrationClient(org, INTEGRATION, AUTH_KEY, SYSTEM_ID))
        .id;
      const orgDefault = async () =>
        (await listIntegrationClients(org, INTEGRATION, AUTH_KEY)).find((c) => c.is_default)
          ?.client_ref;
      expect(await orgDefault()).toBe(first);
      await setDefaultIntegrationClient(org, INTEGRATION, AUTH_KEY, second);
      expect(await orgDefault()).toBe(second);
      await setDefaultIntegrationClient(org, INTEGRATION, AUTH_KEY, adopted);
      expect(await orgDefault()).toBe(adopted);
      // The org tier moved; spaceA (no own rows) inherits it.
      expect(await spaceDefault()).toBe(adopted);
    });

    it("org tier: a bare platform client id is a 400 (a row UUID only)", async () => {
      seedSystemClient(true);
      await seedClient({ spaceId: null, clientId: "org-client", isDefault: true });
      await seedAdoption({ spaceId: null });
      for (const ref of [SYSTEM_ID, SYSTEM_ID_2]) {
        await expect(
          setDefaultIntegrationClient(org, INTEGRATION, AUTH_KEY, ref),
        ).rejects.toMatchObject({ status: 400 });
      }
    });

    it("org tier: a space client or an unknown ref is a 400", async () => {
      const own = await seedClient({
        spaceId: spaceA.spaceId,
        clientId: "space-a",
        isDefault: true,
      });
      for (const ref of [own, "does-not-exist"]) {
        await expect(
          setDefaultIntegrationClient(org, INTEGRATION, AUTH_KEY, ref),
        ).rejects.toMatchObject({ status: 400 });
      }
    });
  });

  describe("org create guards", () => {
    it("stores an org row (spaceId null), default when first", async () => {
      const client = await createIntegrationOAuthClient(org, INTEGRATION, AUTH_KEY, {
        clientId: "org-1",
        clientSecret: "s1",
      });
      expect(client).toMatchObject({ spaceId: null, isDefault: true, client_id: "org-1" });
      // A space client created afterwards is still the default of its own tier.
      const own = await createIntegrationOAuthClient(spaceA, INTEGRATION, AUTH_KEY, {
        clientId: "space-a",
        clientSecret: "sa",
      });
      expect(own.isDefault).toBe(true);
    });

    it("rejects a non-oauth2 auth", async () => {
      await expect(
        createIntegrationOAuthClient(org, INTEGRATION, "key", { clientId: "x", clientSecret: "s" }),
      ).rejects.toMatchObject({ status: 400 });
    });

    it("rejects a manual client on an auto-provisioned (DCR/CIMD) auth at both tiers", async () => {
      for (const owner of [org, spaceA]) {
        await expect(
          createIntegrationOAuthClient(owner, REMOTE, "oauth", {
            clientId: "x",
            clientSecret: "s",
          }),
        ).rejects.toMatchObject({ status: 400 });
      }
      // The DCR path itself registers its client at the org tier.
      const dcr = await createIntegrationOAuthClient(
        org,
        REMOTE,
        "oauth",
        { clientId: "dcr", clientSecret: "", tokenEndpointAuthMethod: "none" },
        { autoProvisioned: true },
      );
      // A machine client is found by its issuer, never the default.
      expect(dcr).toMatchObject({ spaceId: null, autoProvisioned: true, isDefault: false });
    });

    it("refuses adopting a platform client on a non-oauth2 auth and on an auto-provisioned auth", async () => {
      // The registry offers a client for both, so the refusal is the auth check's, not the registry's.
      initSystemIntegrations([
        {
          id: INTEGRATION,
          clients: [
            { id: "key-sys", auth_key: "key", client_id: "k", client_secret: "s" },
            { id: SYSTEM_ID, auth_key: AUTH_KEY, client_id: "c", client_secret: "s" },
          ],
        },
        {
          id: REMOTE,
          clients: [
            {
              id: "remote-sys",
              auth_key: "oauth",
              client_id: "r",
              token_endpoint_auth_method: "none",
            },
          ],
        },
      ]);
      for (const owner of [org, spaceA]) {
        await expect(
          adoptSystemIntegrationClient(owner, INTEGRATION, "key", "key-sys"),
        ).rejects.toMatchObject({ status: 400, message: expect.stringContaining("not oauth2") });
        await expect(
          adoptSystemIntegrationClient(owner, REMOTE, "oauth", "remote-sys"),
        ).rejects.toMatchObject({
          status: 400,
          message: expect.stringContaining("provisions its OAuth client automatically"),
        });
      }
      expect(await db.select().from(integrationOauthClients)).toHaveLength(0);
      // The same client on a classic oauth2 auth is adoptable.
      const adopted = await adoptSystemIntegrationClient(org, INTEGRATION, AUTH_KEY, SYSTEM_ID);
      expect(adopted.system_client_ref).toBe(SYSTEM_ID);
    });

    it("rejects an integration of another org", async () => {
      await expect(
        createIntegrationOAuthClient(org, "@other/probe", AUTH_KEY, {
          clientId: "x",
          clientSecret: "s",
        }),
      ).rejects.toMatchObject({ status: 404 });
    });
  });

  describe("update / delete by id", () => {
    const input = { clientSecret: "new", redirectUri: "https://example.com/cb" };

    it("update matches the tier and the integration (404 otherwise)", async () => {
      const orgRow = await seedClient({ spaceId: null, clientId: "org-client" });
      const spaceRow = await seedClient({ spaceId: spaceA.spaceId, clientId: "space-a" });
      for (const [owner, id, pkg] of [
        [spaceA, orgRow, INTEGRATION],
        [org, spaceRow, INTEGRATION],
        [spaceA, spaceRow, REMOTE],
        [org, orgRow, REMOTE],
      ] as const) {
        await expect(updateIntegrationOAuthClient(owner, pkg, id, input)).rejects.toMatchObject({
          status: 404,
        });
      }
      const { previous, client } = await updateIntegrationOAuthClient(
        org,
        INTEGRATION,
        orgRow,
        input,
      );
      expect(previous).toMatchObject({ client_id: "org-client", redirect_uri: null });
      expect(client).toMatchObject({
        client_id: "org-client",
        redirect_uri: "https://example.com/cb",
        spaceId: null,
      });
    });

    it("delete matches the tier and the integration (404 otherwise)", async () => {
      const orgRow = await seedClient({ spaceId: null, clientId: "org-client" });
      const spaceRow = await seedClient({ spaceId: spaceA.spaceId, clientId: "space-a" });
      for (const [owner, id, pkg] of [
        [spaceA, orgRow, INTEGRATION],
        [org, spaceRow, INTEGRATION],
        [spaceA, spaceRow, REMOTE],
      ] as const) {
        await expect(deleteIntegrationOAuthClient(owner, pkg, id)).rejects.toMatchObject({
          status: 404,
        });
      }
      expect(await deleteIntegrationOAuthClient(spaceA, INTEGRATION, spaceRow)).toMatchObject({
        client: { id: spaceRow, client_id: "space-a" },
        deletedConnections: 0,
        disabledScheduleIds: [],
      });
    });

    it("org delete cascades the org's connections it minted, not another org's", async () => {
      const orgRow = await seedClient({ spaceId: null, clientId: "org-client", isDefault: true });
      const endUser = await seedEndUser({ orgId: ctx.orgId, spaceId: spaceB.spaceId });
      await seedConnection({
        spaceId: null,
        originSpaceId: spaceA.spaceId,
        userId: ctx.user.id,
        clientRef: orgRow,
      });
      await seedConnection({ spaceId: spaceB.spaceId, endUserId: endUser.id, clientRef: orgRow });
      await seedConnection({
        spaceId: null,
        orgId: other.orgId,
        userId: other.user.id,
        clientRef: orgRow,
      });
      expect(await deleteIntegrationOAuthClient(org, INTEGRATION, orgRow)).toMatchObject({
        deletedConnections: 2,
        disabledScheduleIds: [],
      });
      const left = await db
        .select({ orgId: integrationConnections.orgId })
        .from(integrationConnections)
        .where(eq(integrationConnections.clientRef, orgRow));
      expect(left).toEqual([{ orgId: other.orgId }]);
    });
  });

  describe("connection_count", () => {
    it("counts per tier the connections each client minted, and the org delete removes that many", async () => {
      const orgRow = await seedClient({ spaceId: null, clientId: "org-client", isDefault: true });
      const spaceRow = await seedClient({ spaceId: spaceA.spaceId, clientId: "space-a" });
      const endUser = await seedEndUser({ orgId: ctx.orgId, spaceId: spaceB.spaceId });
      // Org client: one org-level row, one space-B row, and another org's row it never counts.
      await seedConnection({
        spaceId: null,
        originSpaceId: spaceA.spaceId,
        userId: ctx.user.id,
        clientRef: orgRow,
      });
      await seedConnection({ spaceId: spaceB.spaceId, endUserId: endUser.id, clientRef: orgRow });
      await seedConnection({
        spaceId: null,
        orgId: other.orgId,
        userId: other.user.id,
        clientRef: orgRow,
      });
      // Space client: two rows in space A.
      for (const label of ["Connexion 1", "Connexion 2"]) {
        await seedConnection({
          spaceId: spaceA.spaceId,
          userId: ctx.user.id,
          clientRef: spaceRow,
          label,
        });
      }

      const countsOf = async (owner: SpaceScope | OrgScope) =>
        Object.fromEntries(
          (await listIntegrationClients(owner, INTEGRATION, AUTH_KEY)).map((c) => [
            c.client_ref,
            c.connection_count,
          ]),
        );
      // Space A serves the org-level row and its own; space B its own and the org-level row.
      expect(await countsOf(spaceA)).toEqual({ [orgRow]: 1, [spaceRow]: 2 });
      expect(await countsOf(spaceB)).toEqual({ [orgRow]: 2 });
      // The org list counts every row of the org, and its delete removes exactly that many.
      expect(await countsOf(org)).toEqual({ [orgRow]: 2 });
      expect(await deleteIntegrationOAuthClient(org, INTEGRATION, orgRow)).toMatchObject({
        deletedConnections: 2,
      });
      expect(await countsOf(spaceA)).toEqual({ [spaceRow]: 2 });
      expect(await deleteIntegrationOAuthClient(spaceA, INTEGRATION, spaceRow)).toMatchObject({
        deletedConnections: 2,
      });
    });
  });

  describe("promote", () => {
    it("moves a space client to the org; its connections still refresh from every space", async () => {
      const id = await seedClient({
        spaceId: spaceA.spaceId,
        clientId: "space-a",
        isDefault: true,
      });
      await seedConnection({ spaceId: spaceA.spaceId, userId: ctx.user.id, clientRef: id });
      const { client: promoted } = await promoteIntegrationOAuthClient(spaceA, INTEGRATION, id);
      expect(promoted).toMatchObject({ id, spaceId: null, isDefault: true, client_id: "space-a" });
      for (const scope of [spaceA, spaceB]) {
        expect(
          await resolveIntegrationClientById(id, scope, INTEGRATION, AUTH_KEY, undefined),
        ).toMatchObject({ clientId: "space-a", clientSecret: "space-a-secret" });
      }
      const [conn] = await db
        .select({ clientRef: integrationConnections.clientRef })
        .from(integrationConnections)
        .where(eq(integrationConnections.originSpaceId, spaceA.spaceId));
      expect(conn?.clientRef).toBe(id);
    });

    it("widens the members' connections it minted, keeping shares and deduping labels", async () => {
      const id = await seedClient({ spaceId: spaceA.spaceId, clientId: "space-a" });
      const endUser = await seedEndUser({ orgId: ctx.orgId, spaceId: spaceA.spaceId });
      seedSystemClient();
      const orgAdoption = await seedAdoption({ spaceId: null });
      await seedConnection({ spaceId: null, userId: ctx.user.id, clientRef: orgAdoption });
      const mine = await seedConnection({
        spaceId: spaceA.spaceId,
        userId: ctx.user.id,
        clientRef: id,
        sharedSpaceIds: [spaceA.spaceId],
      });
      const endUsers = await seedConnection({
        spaceId: spaceA.spaceId,
        endUserId: endUser.id,
        clientRef: id,
      });

      const { widened } = await promoteIntegrationOAuthClient(spaceA, INTEGRATION, id);
      expect(widened.map((w) => w.id)).toContain(mine);

      const byId = new Map(
        (await db.select().from(integrationConnections)).map((row) => [row.id, row]),
      );
      expect(byId.get(mine)).toMatchObject({
        spaceId: null,
        originSpaceId: spaceA.spaceId,
        label: "Connexion 1 (2)",
      });
      expect(
        (
          await db
            .select({ spaceId: integrationConnectionShares.spaceId })
            .from(integrationConnectionShares)
            .where(eq(integrationConnectionShares.connectionId, mine))
        ).map((row) => row.spaceId),
      ).toEqual([spaceA.spaceId]);
      expect(byId.get(endUsers)).toMatchObject({
        spaceId: spaceA.spaceId,
        originSpaceId: null,
        label: "Connexion 1",
      });
    });

    it("keeps the org's existing default", async () => {
      const orgDefault = await seedClient({ spaceId: null, clientId: "org-d", isDefault: true });
      const id = await seedClient({
        spaceId: spaceA.spaceId,
        clientId: "space-a",
        isDefault: true,
      });
      const { client } = await promoteIntegrationOAuthClient(spaceA, INTEGRATION, id);
      expect(client).toMatchObject({ spaceId: null, isDefault: false });
      const clients = await listIntegrationClients(org, INTEGRATION, AUTH_KEY);
      expect(clients.find((c) => c.is_default)?.client_ref).toBe(orgDefault);
    });

    it("404s another space's client, an org client and another integration's id", async () => {
      const spaceBRow = await seedClient({ spaceId: spaceB.spaceId, clientId: "space-b" });
      const orgRow = await seedClient({ spaceId: null, clientId: "org-client" });
      const own = await seedClient({ spaceId: spaceA.spaceId, clientId: "space-a" });
      for (const [id, pkg] of [
        [spaceBRow, INTEGRATION],
        [orgRow, INTEGRATION],
        [own, REMOTE],
      ] as const) {
        await expect(promoteIntegrationOAuthClient(spaceA, pkg, id)).rejects.toMatchObject({
          status: 404,
        });
      }
    });

    it("moves a legacy space auto-provisioned client and widens its connections", async () => {
      const id = await seedClient({
        spaceId: spaceA.spaceId,
        clientId: "dcr",
        isDefault: true,
        autoProvisioned: true,
      });
      const conn = await seedConnection({
        spaceId: spaceA.spaceId,
        userId: ctx.user.id,
        clientRef: id,
      });
      const { client } = await promoteIntegrationOAuthClient(spaceA, INTEGRATION, id);
      expect(client).toMatchObject({
        id,
        spaceId: null,
        autoProvisioned: true,
        // Moved, not made default: the auto-provisioned path finds it by its issuer.
        isDefault: false,
      });
      const [row] = await db
        .select()
        .from(integrationConnections)
        .where(eq(integrationConnections.id, conn));
      expect(row).toMatchObject({ spaceId: null, originSpaceId: spaceA.spaceId, clientRef: id });
    });

    it("409s a legacy space auto-provisioned client when the org already holds one", async () => {
      const orgAuto = await seedClient({
        spaceId: null,
        clientId: "dcr-org",
        isDefault: true,
        autoProvisioned: true,
      });
      const id = await seedClient({
        spaceId: spaceA.spaceId,
        clientId: "dcr",
        isDefault: true,
        autoProvisioned: true,
      });
      await expect(promoteIntegrationOAuthClient(spaceA, INTEGRATION, id)).rejects.toMatchObject({
        status: 409,
        code: "auto_client_exists_at_org",
      });
      const rows = await db
        .select({ id: integrationOauthClients.id, spaceId: integrationOauthClients.spaceId })
        .from(integrationOauthClients);
      expect(rows).toHaveLength(2);
      expect(rows.find((r) => r.id === id)?.spaceId).toBe(spaceA.spaceId);
      expect(rows.find((r) => r.id === orgAuto)?.spaceId).toBeNull();
    });
  });

  it("an adopted platform client makes the auth connectable until the deployment stops providing it", async () => {
    seedSystemClient();
    await seedAdoption({ spaceId: null, isDefault: true });
    const connectable = async () => {
      const { auths } = await getIntegrationAuthStatuses(
        spaceA,
        INTEGRATION,
        memberReader(),
        null,
        "usable",
      );
      const registrations = await readOAuthClientRegistrations(
        ctx.orgId,
        [INTEGRATION],
        [spaceA.spaceId],
      );
      return {
        hasClient: auths.find((a) => a.auth_key === AUTH_KEY)?.has_oauth_client,
        connectable: isAuthConnectable(
          INTEGRATION,
          probeManifest(INTEGRATION),
          AUTH_KEY,
          OAUTH2_AUTH,
          registrations,
        ),
      };
    };
    expect(await connectable()).toEqual({ hasClient: true, connectable: true });
    __resetSystemIntegrationsForTest();
    expect(await connectable()).toEqual({ hasClient: false, connectable: false });
  });

  it("has_oauth_client is true when only an org client exists", async () => {
    await seedClient({ spaceId: null, clientId: "org-client", isDefault: true });
    const { auths } = await getIntegrationAuthStatuses(
      spaceA,
      INTEGRATION,
      memberReader(),
      null,
      "usable",
    );
    expect(auths.find((a) => a.auth_key === AUTH_KEY)?.has_oauth_client).toBe(true);
    expect(auths.find((a) => a.auth_key === "key")?.has_oauth_client).toBe(false);
  });

  // Read as `manifestHasRequiredAuth` reads it: absent means false.
  it("auths[].required is the auth's dev.appstrate/auth flag, false when absent", async () => {
    const manifest = probeManifest(INTEGRATION) as unknown as {
      auths: Record<string, Record<string, unknown>>;
    };
    manifest.auths[AUTH_KEY]!._meta = { "dev.appstrate/auth": { required: true } };
    await db.update(packages).set({ draftManifest: manifest }).where(eq(packages.id, INTEGRATION));

    const { auths } = await getIntegrationAuthStatuses(
      spaceA,
      INTEGRATION,
      memberReader(),
      null,
      "usable",
    );
    expect(auths.find((a) => a.auth_key === AUTH_KEY)?.required).toBe(true);
    expect(auths.find((a) => a.auth_key === "key")?.required).toBe(false);
  });
});
