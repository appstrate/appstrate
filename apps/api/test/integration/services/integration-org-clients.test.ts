// SPDX-License-Identifier: Apache-2.0

/**
 * Org-level integration OAuth clients (issue #1264): a client row with
 * `space_id IS NULL` is inherited by every space of its org. A space's default is its
 * own choice, else the org default (`is_default`) — connect, both client lists and
 * set-default all read that rule; refresh by id reads the connection's scope. A platform client (`SYSTEM_INTEGRATIONS`) is no tier of it: it
 * only enters through an ADOPTING row, which is an ordinary client of its tier.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { and, eq, isNull, sql } from "drizzle-orm";
import { db, truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { backendPid, waitsOn } from "../../helpers/pg-locks.ts";
import { describeRequiresPostgres } from "../../helpers/tier.ts";
import {
  seedEndUser,
  seedOAuthClient,
  seedOrgOffer,
  seedPackage,
  seedSpace,
  seedSpaceClientChoice,
  seedSpacePackage,
  spaceClientChoice,
} from "../../helpers/seed.ts";
import {
  integrationConnectionShares,
  integrationConnections,
  integrationOauthClients,
  orgPackageOffers,
  packages,
  spacePackages,
} from "@appstrate/db/schema";
import { withdrawPlacement } from "../../../src/services/package-placement.ts";
import { updateSpacePackage } from "../../../src/services/space-packages.ts";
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
  setOrgDefaultIntegrationClient,
  setSpaceDefaultIntegrationClient,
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

  /** The space of `scope` chooses `clientId` as its default for the auth. */
  async function chooseFor(scope: SpaceScope, clientId: string): Promise<void> {
    await seedSpaceClientChoice(scope.spaceId, INTEGRATION, AUTH_KEY, clientId);
  }

  async function choiceOf(scope: SpaceScope): Promise<string | undefined> {
    return spaceClientChoice(scope.spaceId, INTEGRATION, AUTH_KEY);
  }

  /** A client row of the probe auth: `spaceId: null` = org row; `isDefault` = its tier's default. */
  function seedClient(opts: {
    spaceId: string | null;
    clientId: string;
    isDefault?: boolean;
    orgId?: string;
    autoProvisioned?: boolean;
  }): Promise<string> {
    return seedOAuthClient({
      ...opts,
      orgId: opts.orgId ?? ctx.orgId,
      integrationId: INTEGRATION,
      authKey: AUTH_KEY,
    });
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

  /** A row adopting platform client `ref` for the tier (`spaceId: null` = org). Returns its id. */
  function seedAdoption(opts: {
    spaceId: string | null;
    isDefault?: boolean;
    ref?: string;
  }): Promise<string> {
    return seedOAuthClient({
      orgId: ctx.orgId,
      spaceId: opts.spaceId,
      integrationId: INTEGRATION,
      authKey: AUTH_KEY,
      systemClientRef: opts.ref ?? SYSTEM_ID,
      isDefault: opts.isDefault,
    });
  }

  /** The integration's placement row in `scope`'s space, if any. */
  async function placementOf(scope: SpaceScope) {
    const [row] = await db
      .select()
      .from(spacePackages)
      .where(
        and(eq(spacePackages.spaceId, scope.spaceId), eq(spacePackages.packageId, INTEGRATION)),
      );
    return row;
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

    it("a space's chosen client overrides the org default", async () => {
      await seedClient({ spaceId: null, clientId: "org-default", isDefault: true });
      await seedClient({ spaceId: spaceA.spaceId, clientId: "space-a", isDefault: true });
      expect(await connectClientId(spaceA)).toBe("space-a");
      expect(await connectClientId(spaceB)).toBe("org-default");
    });

    it("the org default beats a space client the space did not choose", async () => {
      await seedClient({ spaceId: spaceA.spaceId, clientId: "space-a" });
      await seedClient({ spaceId: null, clientId: "org-default", isDefault: true });
      expect(await connectClientId(spaceA)).toBe("org-default");
    });

    it("there is no implicit fallback: unflagged clients and unchosen space clients serve nothing", async () => {
      await seedClient({ spaceId: null, clientId: "org-unflagged" });
      await seedClient({ spaceId: spaceA.spaceId, clientId: "space-unchosen" });
      await expect(connectClientId(spaceA)).rejects.toMatchObject({
        status: 409,
        code: "oauth_client_default_missing",
      });
      // The env declares a platform client nobody adopted: no tier of the cascade either.
      seedSystemClient();
      await expect(connectClientId(spaceA)).rejects.toMatchObject({
        status: 409,
        code: "oauth_client_default_missing",
      });
    });

    it("a space may choose an org client that is not the org default", async () => {
      await seedClient({ spaceId: null, clientId: "org-default", isDefault: true });
      const other = await seedClient({ spaceId: null, clientId: "org-other" });
      await chooseFor(spaceA, other);
      expect(await connectClientId(spaceA)).toBe("org-other");
      expect(await connectClientId(spaceB)).toBe("org-default");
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
    const rows = (listed: Awaited<ReturnType<typeof listIntegrationClients>>) =>
      listed.clients.map((c) => [c.client_ref, c.source]);
    /** Every space of the org, as a caller seeing them all hands them to the org list. */
    const allSpaces = () => new Set([spaceA.spaceId, spaceB.spaceId]);

    it("org list: the org's own clients and adoptions only, inheriting nothing", async () => {
      seedSystemClient(true);
      // Declared but unadopted: nothing is listed.
      expect(await listIntegrationClients(org, INTEGRATION, AUTH_KEY)).toEqual({
        clients: [],
        default: null,
        org_default_ref: null,
        default_enforced: false,
      });
      const orgRow = await seedClient({ spaceId: null, clientId: "org-client", isDefault: true });
      const adopted = await seedAdoption({ spaceId: null });
      await seedClient({ spaceId: spaceA.spaceId, clientId: "space-a", isDefault: true });
      const listed = await listIntegrationClients(org, INTEGRATION, AUTH_KEY);
      expect(rows(listed)).toEqual([
        [orgRow, "org"],
        [adopted, "org"],
      ]);
      expect(listed.default).toEqual({ client_ref: orgRow, inherited: false });
      expect(listed.org_default_ref).toBe(orgRow);
      expect(listed.clients[0]).not.toHaveProperty("is_default");
    });

    it("org list: each client names the spaces that chose it, not the ones inheriting it", async () => {
      const orgDefault = await seedClient({ spaceId: null, clientId: "org-d", isDefault: true });
      const orgOther = await seedClient({ spaceId: null, clientId: "org-o" });
      await chooseFor(spaceA, orgOther);
      const own = await seedClient({
        spaceId: spaceB.spaceId,
        clientId: "space-b",
        isDefault: true,
      });
      const listed = await listIntegrationClients(org, INTEGRATION, AUTH_KEY, allSpaces());
      const byRef = new Map(listed.clients.map((c) => [c.client_ref, c.default_in_space_ids]));
      expect(byRef.get(orgDefault)).toEqual([]);
      expect(byRef.get(orgOther)).toEqual([spaceA.spaceId]);
      // A space client is not an org row, so it is not on the org list.
      expect(byRef.has(own)).toBe(false);
    });

    it("org list: names only the choosing spaces among those the caller sees", async () => {
      await seedClient({ spaceId: null, clientId: "org-d", isDefault: true });
      const orgOther = await seedClient({ spaceId: null, clientId: "org-o" });
      await chooseFor(spaceA, orgOther);
      await chooseFor(spaceB, orgOther);
      const seenOf = async (seen: Set<string>) =>
        (await listIntegrationClients(org, INTEGRATION, AUTH_KEY, seen)).clients.find(
          (c) => c.client_ref === orgOther,
        )!.default_in_space_ids;
      expect(await seenOf(allSpaces())).toEqual([spaceA.spaceId, spaceB.spaceId].sort());
      expect(await seenOf(new Set([spaceB.spaceId]))).toEqual([spaceB.spaceId]);
      expect(await seenOf(new Set())).toEqual([]);
    });

    it("space list: the org's clients and the space's own, its choice the default", async () => {
      seedSystemClient();
      const orgDefault = await seedClient({ spaceId: null, clientId: "org-d", isDefault: true });
      const orgOther = await seedClient({ spaceId: null, clientId: "org-o" });
      const own = await seedClient({
        spaceId: spaceA.spaceId,
        clientId: "space-a",
        isDefault: true,
      });
      const sorted = (r: unknown[][]) =>
        [...r].sort((x, y) => String(x[0]).localeCompare(String(y[0])));
      const a = await listIntegrationClients(spaceA, INTEGRATION, AUTH_KEY);
      expect(sorted(rows(a))).toEqual(
        sorted([
          [orgDefault, "org"],
          [orgOther, "org"],
          [own, "space"],
        ]),
      );
      expect(a.default).toEqual({ client_ref: own, inherited: false });
      expect(a.org_default_ref).toBe(orgDefault);
      expect(a.clients[0]).not.toHaveProperty("default_in_space_ids");
      const b = await listIntegrationClients(spaceB, INTEGRATION, AUTH_KEY);
      expect(sorted(rows(b))).toEqual(
        sorted([
          [orgDefault, "org"],
          [orgOther, "org"],
        ]),
      );
      expect(b.default).toEqual({ client_ref: orgDefault, inherited: true });
      expect(b.org_default_ref).toBe(orgDefault);
    });

    it("space list: an own client the space did not choose is not the default", async () => {
      await seedClient({ spaceId: spaceA.spaceId, clientId: "space-a" });
      await seedClient({ spaceId: null, clientId: "org-o" });
      const listed = await listIntegrationClients(spaceA, INTEGRATION, AUTH_KEY);
      expect(listed.default).toBeNull();
      expect(listed.org_default_ref).toBeNull();
    });
  });

  describe("set default", () => {
    async function spaceDefault(): Promise<string | undefined> {
      return (await listIntegrationClients(spaceA, INTEGRATION, AUTH_KEY)).default?.client_ref;
    }

    it("space tier: chooses an org client, then its own, then null inherits", async () => {
      const orgDefault = await seedClient({ spaceId: null, clientId: "org-d", isDefault: true });
      const orgOther = await seedClient({ spaceId: null, clientId: "org-o" });
      const own = await seedClient({
        spaceId: spaceA.spaceId,
        clientId: "space-a",
        isDefault: true,
      });
      expect(await spaceDefault()).toBe(own);
      await setSpaceDefaultIntegrationClient(spaceA, INTEGRATION, AUTH_KEY, orgOther);
      expect(await spaceDefault()).toBe(orgOther);
      await setSpaceDefaultIntegrationClient(spaceA, INTEGRATION, AUTH_KEY, own);
      expect(await spaceDefault()).toBe(own);
      await setSpaceDefaultIntegrationClient(spaceA, INTEGRATION, AUTH_KEY, null);
      expect(await choiceOf(spaceA)).toBeUndefined();
      expect(await spaceDefault()).toBe(orgDefault);
      // The org's flag never moved.
      const [flagged] = await db
        .select({ id: integrationOauthClients.id })
        .from(integrationOauthClients)
        .where(eq(integrationOauthClients.isDefault, true));
      expect(flagged!.id).toBe(orgDefault);
    });

    it("space tier: a client of another space or an unknown ref is a 400", async () => {
      await seedClient({ spaceId: null, clientId: "org-d", isDefault: true });
      const ofB = await seedClient({ spaceId: spaceB.spaceId, clientId: "space-b" });
      for (const ref of [ofB, crypto.randomUUID(), "does-not-exist"]) {
        await expect(
          setSpaceDefaultIntegrationClient(spaceA, INTEGRATION, AUTH_KEY, ref),
        ).rejects.toMatchObject({ status: 400 });
      }
    });

    it("space tier: an auto-provisioned client cannot be chosen", async () => {
      const dcr = await seedClient({ spaceId: null, clientId: "dcr", autoProvisioned: true });
      await expect(
        setSpaceDefaultIntegrationClient(spaceA, INTEGRATION, AUTH_KEY, dcr),
      ).rejects.toMatchObject({ status: 400 });
    });

    it("space tier: a space with no own client chooses an org adoption, writing no row but its choice", async () => {
      seedSystemClient();
      const adoption = await seedAdoption({ spaceId: null, isDefault: true });
      await setSpaceDefaultIntegrationClient(spaceA, INTEGRATION, AUTH_KEY, adoption);
      expect(await choiceOf(spaceA)).toBe(adoption);
      const spaceRows = await db
        .select({ id: integrationOauthClients.id })
        .from(integrationOauthClients)
        .where(eq(integrationOauthClients.spaceId, spaceA.spaceId));
      expect(spaceRows).toEqual([]);
    });

    it("space tier: an org adoption is refused 409 while its platform client is absent from the deployment", async () => {
      seedSystemClient();
      const adoption = await seedAdoption({ spaceId: null, isDefault: true });
      __resetSystemIntegrationsForTest();
      await expect(
        setSpaceDefaultIntegrationClient(spaceA, INTEGRATION, AUTH_KEY, adoption),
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
        (await listIntegrationClients(org, INTEGRATION, AUTH_KEY)).org_default_ref;
      expect(await orgDefault()).toBe(first);
      await setOrgDefaultIntegrationClient(org, INTEGRATION, AUTH_KEY, second);
      expect(await orgDefault()).toBe(second);
      await setOrgDefaultIntegrationClient(org, INTEGRATION, AUTH_KEY, adopted);
      expect(await orgDefault()).toBe(adopted);
      // The org tier moved; spaceA (no choice) inherits it.
      expect(await spaceDefault()).toBe(adopted);
    });

    it("a client deleted before the default is set is a 400, never a 500", async () => {
      const orgDefault = await seedClient({ spaceId: null, clientId: "org-a", isDefault: true });
      const gone = await seedClient({ spaceId: null, clientId: "org-b" });
      const own = await seedClient({ spaceId: spaceA.spaceId, clientId: "space-a" });
      await deleteIntegrationOAuthClient(org, INTEGRATION, gone);
      await deleteIntegrationOAuthClient(spaceA, INTEGRATION, own);
      for (const ref of [gone, own]) {
        await expect(
          setSpaceDefaultIntegrationClient(spaceA, INTEGRATION, AUTH_KEY, ref),
        ).rejects.toMatchObject({ status: 400 });
      }
      await expect(
        setOrgDefaultIntegrationClient(org, INTEGRATION, AUTH_KEY, gone),
      ).rejects.toMatchObject({ status: 400 });
      // The org default is untouched by the refused call.
      const flagged = await db
        .select({ id: integrationOauthClients.id })
        .from(integrationOauthClients)
        .where(
          and(isNull(integrationOauthClients.spaceId), eq(integrationOauthClients.isDefault, true)),
        );
      expect(flagged.map((r) => r.id)).toEqual([orgDefault]);
    });

    it("org tier: a bare platform client id is a 400 (a row UUID only)", async () => {
      seedSystemClient(true);
      await seedClient({ spaceId: null, clientId: "org-client", isDefault: true });
      await seedAdoption({ spaceId: null });
      for (const ref of [SYSTEM_ID, SYSTEM_ID_2]) {
        await expect(
          setOrgDefaultIntegrationClient(org, INTEGRATION, AUTH_KEY, ref),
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
          setOrgDefaultIntegrationClient(org, INTEGRATION, AUTH_KEY, ref),
        ).rejects.toMatchObject({ status: 400 });
      }
    });
  });

  describe("first client of a tier becomes its default", () => {
    it("org: the first manual client is flagged, the next ones are not", async () => {
      const first = await createIntegrationOAuthClient(org, INTEGRATION, AUTH_KEY, {
        clientId: "org-1",
        clientSecret: "s1",
      });
      const second = await createIntegrationOAuthClient(org, INTEGRATION, AUTH_KEY, {
        clientId: "org-2",
        clientSecret: "s2",
      });
      expect(first.isDefault).toBe(true);
      expect(second.isDefault).toBe(false);
    });

    it("space: the first own client becomes the space's choice, the next ones do not replace it", async () => {
      await seedClient({ spaceId: null, clientId: "org-d", isDefault: true });
      const first = await createIntegrationOAuthClient(spaceA, INTEGRATION, AUTH_KEY, {
        clientId: "space-1",
        clientSecret: "s1",
      });
      expect(first.isDefault).toBe(false);
      expect(await choiceOf(spaceA)).toBe(first.id);
      await createIntegrationOAuthClient(spaceA, INTEGRATION, AUTH_KEY, {
        clientId: "space-2",
        clientSecret: "s2",
      });
      expect(await choiceOf(spaceA)).toBe(first.id);
      expect(await choiceOf(spaceB)).toBeUndefined();
    });

    it("space: an adopted platform client is the first client too", async () => {
      seedSystemClient();
      const adopted = await adoptSystemIntegrationClient(spaceA, INTEGRATION, AUTH_KEY, SYSTEM_ID);
      expect(await choiceOf(spaceA)).toBe(adopted.id);
    });

    it("an auto-provisioned client is never a default, at any tier", async () => {
      const dcr = await createIntegrationOAuthClient(
        org,
        REMOTE,
        "oauth",
        { clientId: "dcr", clientSecret: "", tokenEndpointAuthMethod: "none" },
        { autoProvisioned: true },
      );
      expect(dcr.isDefault).toBe(false);
    });
  });

  describe("org create guards", () => {
    it("stores an org row (spaceId null), default when first", async () => {
      const client = await createIntegrationOAuthClient(org, INTEGRATION, AUTH_KEY, {
        clientId: "org-1",
        clientSecret: "s1",
      });
      expect(client).toMatchObject({ spaceId: null, isDefault: true, client_id: "org-1" });
      // A space client created afterwards is the choice of its space, the first of its tier.
      const own = await createIntegrationOAuthClient(spaceA, INTEGRATION, AUTH_KEY, {
        clientId: "space-a",
        clientSecret: "sa",
      });
      expect(own.isDefault).toBe(false);
      expect(await choiceOf(spaceA)).toBe(own.id);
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

  describe("delete and the defaults", () => {
    it("refuses deleting the org default while other manual org clients exist", async () => {
      const orgDefault = await seedClient({ spaceId: null, clientId: "org-d", isDefault: true });
      const other = await seedClient({ spaceId: null, clientId: "org-o" });
      await expect(
        deleteIntegrationOAuthClient(org, INTEGRATION, orgDefault),
      ).rejects.toMatchObject({ status: 409, code: "default_client_in_use" });
      expect(await db.select().from(integrationOauthClients)).toHaveLength(2);
      // Once another one is the default, the former can go; then the last one too.
      await setOrgDefaultIntegrationClient(org, INTEGRATION, AUTH_KEY, other);
      await deleteIntegrationOAuthClient(org, INTEGRATION, orgDefault);
      await deleteIntegrationOAuthClient(org, INTEGRATION, other);
      expect(await db.select().from(integrationOauthClients)).toHaveLength(0);
    });

    it("deleting the last org client is allowed: the org has no default", async () => {
      const only = await seedClient({ spaceId: null, clientId: "org-d", isDefault: true });
      await deleteIntegrationOAuthClient(org, INTEGRATION, only);
      expect((await listIntegrationClients(spaceA, INTEGRATION, AUTH_KEY)).default).toBeNull();
    });

    it("the org default is deletable beside an auto-provisioned org client only", async () => {
      const orgDefault = await seedClient({ spaceId: null, clientId: "org-d", isDefault: true });
      await seedClient({ spaceId: null, clientId: "dcr", autoProvisioned: true });
      await deleteIntegrationOAuthClient(org, INTEGRATION, orgDefault);
    });

    it("deleting a non-default org client is allowed, and the spaces that chose it inherit again", async () => {
      const orgDefault = await seedClient({ spaceId: null, clientId: "org-d", isDefault: true });
      const chosen = await seedClient({ spaceId: null, clientId: "org-o" });
      await chooseFor(spaceA, chosen);
      await deleteIntegrationOAuthClient(org, INTEGRATION, chosen);
      expect(await choiceOf(spaceA)).toBeUndefined();
      expect((await listIntegrationClients(spaceA, INTEGRATION, AUTH_KEY)).default).toEqual({
        client_ref: orgDefault,
        inherited: true,
      });
    });

    it("deleting the client a space chose returns that space to inheriting", async () => {
      const orgDefault = await seedClient({ spaceId: null, clientId: "org-d", isDefault: true });
      const own = await seedClient({
        spaceId: spaceA.spaceId,
        clientId: "space-a",
        isDefault: true,
      });
      expect(await choiceOf(spaceA)).toBe(own);
      await deleteIntegrationOAuthClient(spaceA, INTEGRATION, own);
      expect(await choiceOf(spaceA)).toBeUndefined();
      expect(await connectClientId(spaceA)).toBe("org-d");
      expect((await listIntegrationClients(spaceA, INTEGRATION, AUTH_KEY)).default).toEqual({
        client_ref: orgDefault,
        inherited: true,
      });
    });

    it("refuses deleting a space's chosen client while it holds other usable clients and the org has no default", async () => {
      const chosen = await seedClient({
        spaceId: spaceA.spaceId,
        clientId: "a-1",
        isDefault: true,
      });
      const other = await seedClient({ spaceId: spaceA.spaceId, clientId: "a-2" });
      await expect(deleteIntegrationOAuthClient(spaceA, INTEGRATION, chosen)).rejects.toMatchObject(
        { status: 409, code: "default_client_in_use" },
      );
      expect(await choiceOf(spaceA)).toBe(chosen);
      // Another default first, then the former one goes.
      await setSpaceDefaultIntegrationClient(spaceA, INTEGRATION, AUTH_KEY, other);
      await deleteIntegrationOAuthClient(spaceA, INTEGRATION, chosen);
      expect(await choiceOf(spaceA)).toBe(other);
    });

    it("deletes a space's chosen client beside others once the org has a default to inherit", async () => {
      const orgDefault = await seedClient({ spaceId: null, clientId: "org-d", isDefault: true });
      const chosen = await seedClient({
        spaceId: spaceA.spaceId,
        clientId: "a-1",
        isDefault: true,
      });
      await seedClient({ spaceId: spaceA.spaceId, clientId: "a-2" });
      await deleteIntegrationOAuthClient(spaceA, INTEGRATION, chosen);
      expect(await choiceOf(spaceA)).toBeUndefined();
      expect((await listIntegrationClients(spaceA, INTEGRATION, AUTH_KEY)).default).toEqual({
        client_ref: orgDefault,
        inherited: true,
      });
    });

    it("deletes a space's chosen client when it is the space's last usable one: the space has nothing to choose", async () => {
      seedSystemClient();
      const chosen = await seedClient({
        spaceId: spaceA.spaceId,
        clientId: "a-1",
        isDefault: true,
      });
      // An adoption whose platform client the deployment dropped is not usable.
      await seedAdoption({ spaceId: spaceA.spaceId, ref: SYSTEM_ID_2 });
      await deleteIntegrationOAuthClient(spaceA, INTEGRATION, chosen);
      expect(await choiceOf(spaceA)).toBeUndefined();
    });

    it("refuses a space dropping its choice (409) while it holds usable clients and the org has no default", async () => {
      const own = await seedClient({ spaceId: spaceA.spaceId, clientId: "a-1", isDefault: true });
      await expect(
        setSpaceDefaultIntegrationClient(spaceA, INTEGRATION, AUTH_KEY, null),
      ).rejects.toMatchObject({ status: 409, code: "oauth_client_default_missing" });
      expect(await choiceOf(spaceA)).toBe(own);
      // With an org default to inherit, the same call drops it.
      await seedClient({ spaceId: null, clientId: "org-d", isDefault: true });
      await setSpaceDefaultIntegrationClient(spaceA, INTEGRATION, AUTH_KEY, null);
      expect(await choiceOf(spaceA)).toBeUndefined();
    });

    it("deleting the last org client gives each space with usable clients and no choice its oldest one", async () => {
      const only = await seedClient({ spaceId: null, clientId: "org-d", isDefault: true });
      // Space A (the home): two own clients, no choice — the oldest becomes its choice.
      const newerA = await seedClient({ spaceId: spaceA.spaceId, clientId: "a-new" });
      const oldestA = await seedClient({ spaceId: spaceA.spaceId, clientId: "a-old" });
      // Space C: placed by a row, it chose its newer client — it keeps it.
      const spaceC = { orgId: ctx.orgId, spaceId: (await seedSpace({ orgId: ctx.orgId })).id };
      const oldestC = await seedClient({ spaceId: spaceC.spaceId, clientId: "c-old" });
      const chosenC = await seedClient({ spaceId: spaceC.spaceId, clientId: "c-new" });
      await chooseFor(spaceC, chosenC);
      // Space B: clients that outlived the placement (none here): nothing is written there.
      await seedClient({ spaceId: spaceB.spaceId, clientId: "b-1" });
      const ages: Array<[string, string]> = [
        [oldestA, "2026-01-01"],
        [newerA, "2026-02-01"],
        [oldestC, "2026-01-01"],
        [chosenC, "2026-02-01"],
      ];
      for (const [id, at] of ages) {
        await db
          .update(integrationOauthClients)
          .set({ createdAt: new Date(at) })
          .where(eq(integrationOauthClients.id, id));
      }
      await deleteIntegrationOAuthClient(org, INTEGRATION, only);
      expect(await choiceOf(spaceA)).toBe(oldestA);
      expect(await choiceOf(spaceC)).toBe(chosenC);
      expect(await placementOf(spaceB)).toBeUndefined();
    });

    it("deleting an org client that leaves the org a default writes no space choice", async () => {
      const orgDefault = await seedClient({ spaceId: null, clientId: "org-d", isDefault: true });
      const other = await seedClient({ spaceId: null, clientId: "org-o" });
      await seedClient({ spaceId: spaceA.spaceId, clientId: "a-1" });
      await deleteIntegrationOAuthClient(org, INTEGRATION, other);
      expect(await choiceOf(spaceA)).toBeUndefined();
      expect((await listIntegrationClients(spaceA, INTEGRATION, AUTH_KEY)).default).toEqual({
        client_ref: orgDefault,
        inherited: true,
      });
    });
  });

  describe("the space's choice lives on its placement row", () => {
    it("choosing where the integration is placed without a row creates it, switched as by default", async () => {
      const orgClient = await seedClient({ spaceId: null, clientId: "org-d", isDefault: true });
      // Homed in space A, no row there: an integration is off without one.
      expect(await placementOf(spaceA)).toBeUndefined();
      await setSpaceDefaultIntegrationClient(spaceA, INTEGRATION, AUTH_KEY, orgClient);
      expect(await placementOf(spaceA)).toMatchObject({
        enabled: false,
        placedByOffer: false,
        oauthClientDefaults: { [AUTH_KEY]: orgClient },
      });
    });

    it("choosing in a space the organization offers it to creates the row with the offer's activation", async () => {
      const orgClient = await seedClient({ spaceId: null, clientId: "org-d", isDefault: true });
      const spaceC = { orgId: ctx.orgId, spaceId: (await seedSpace({ orgId: ctx.orgId })).id };
      for (const [mode, enabled] of [
        ["on_by_default", true],
        ["available", false],
      ] as const) {
        await db.delete(orgPackageOffers).where(eq(orgPackageOffers.packageId, INTEGRATION));
        await db.delete(spacePackages).where(eq(spacePackages.packageId, INTEGRATION));
        await seedOrgOffer(ctx.orgId, INTEGRATION, mode);
        expect(await placementOf(spaceC)).toBeUndefined();
        await setSpaceDefaultIntegrationClient(spaceC, INTEGRATION, AUTH_KEY, orgClient);
        expect({ mode, row: await placementOf(spaceC) }).toMatchObject({
          mode,
          row: { enabled, placedByOffer: true, oauthClientDefaults: { [AUTH_KEY]: orgClient } },
        });
      }
    });

    it("an existing row keeps its state; choosing where the integration is not placed is a 404", async () => {
      const orgClient = await seedClient({ spaceId: null, clientId: "org-d", isDefault: true });
      await seedSpacePackage(spaceA.spaceId, INTEGRATION, { enabled: true });
      await setSpaceDefaultIntegrationClient(spaceA, INTEGRATION, AUTH_KEY, orgClient);
      expect((await placementOf(spaceA))!.enabled).toBe(true);
      await expect(
        setSpaceDefaultIntegrationClient(spaceB, INTEGRATION, AUTH_KEY, orgClient),
      ).rejects.toMatchObject({ status: 404 });
      await expect(
        setSpaceDefaultIntegrationClient(spaceB, INTEGRATION, AUTH_KEY, null),
      ).rejects.toMatchObject({ status: 404 });
      expect(await placementOf(spaceB)).toBeUndefined();
    });

    it("keepExisting leaves a stored choice alone; without it the choice is replaced", async () => {
      const stored = crypto.randomUUID();
      const next = crypto.randomUUID();
      await chooseFor(spaceA, stored);
      await updateSpacePackage(spaceA, INTEGRATION, {
        oauthClientDefault: { authKey: AUTH_KEY, clientId: next, keepExisting: true },
      });
      expect(await choiceOf(spaceA)).toBe(stored);
      await updateSpacePackage(spaceA, INTEGRATION, {
        oauthClientDefault: { authKey: "other", clientId: next, keepExisting: true },
      });
      expect(await spaceClientChoice(spaceA.spaceId, INTEGRATION, "other")).toBe(next);
      await updateSpacePackage(spaceA, INTEGRATION, {
        oauthClientDefault: { authKey: AUTH_KEY, clientId: next },
      });
      expect(await choiceOf(spaceA)).toBe(next);
    });

    it("inheriting where the integration is placed without a row creates no row", async () => {
      expect(await placementOf(spaceA)).toBeUndefined();
      await setSpaceDefaultIntegrationClient(spaceA, INTEGRATION, AUTH_KEY, null);
      expect(await placementOf(spaceA)).toBeUndefined();
    });

    it("creating a space client where the integration is not placed is a 404 and leaves no client", async () => {
      await expect(
        createIntegrationOAuthClient(spaceB, INTEGRATION, AUTH_KEY, {
          clientId: "space-b",
          clientSecret: "secret",
        }),
      ).rejects.toMatchObject({ status: 404 });
      const rows = await db
        .select()
        .from(integrationOauthClients)
        .where(eq(integrationOauthClients.spaceId, spaceB.spaceId));
      expect(rows).toEqual([]);
      expect(await placementOf(spaceB)).toBeUndefined();
    });

    it("inheriting removes the auth's entry only", async () => {
      const orgClient = await seedClient({ spaceId: null, clientId: "org-d", isDefault: true });
      const otherAuthClient = crypto.randomUUID();
      await chooseFor(spaceA, orgClient);
      await seedSpaceClientChoice(spaceA.spaceId, INTEGRATION, "key", otherAuthClient);
      await setSpaceDefaultIntegrationClient(spaceA, INTEGRATION, AUTH_KEY, null);
      expect((await placementOf(spaceA))!.oauthClientDefaults).toEqual({ key: otherAuthClient });
    });

    it("deleting an org client clears its entry in every space that chose it, and nothing else", async () => {
      await seedClient({ spaceId: null, clientId: "org-d", isDefault: true });
      const chosen = await seedClient({ spaceId: null, clientId: "org-o" });
      const kept = await seedClient({ spaceId: null, clientId: "org-k" });
      const otherAuthClient = crypto.randomUUID();
      await chooseFor(spaceA, chosen);
      await chooseFor(spaceB, chosen);
      await seedSpaceClientChoice(spaceA.spaceId, INTEGRATION, "key", otherAuthClient);
      const spaceC = { orgId: ctx.orgId, spaceId: (await seedSpace({ orgId: ctx.orgId })).id };
      await chooseFor(spaceC, kept);
      await deleteIntegrationOAuthClient(org, INTEGRATION, chosen);
      expect((await placementOf(spaceA))!.oauthClientDefaults).toEqual({ key: otherAuthClient });
      expect((await placementOf(spaceB))!.oauthClientDefaults).toEqual({});
      expect(await choiceOf(spaceC)).toBe(kept);
      const listed = await listIntegrationClients(
        org,
        INTEGRATION,
        AUTH_KEY,
        new Set([spaceA.spaceId, spaceB.spaceId, spaceC.spaceId]),
      );
      expect(listed.clients.find((c) => c.client_ref === kept)!.default_in_space_ids).toEqual([
        spaceC.spaceId,
      ]);
    });

    it("deleting a space client clears its space's entry", async () => {
      const own = await seedClient({
        spaceId: spaceB.spaceId,
        clientId: "space-b",
        isDefault: true,
      });
      expect(await choiceOf(spaceB)).toBe(own);
      await deleteIntegrationOAuthClient(spaceB, INTEGRATION, own);
      expect((await placementOf(spaceB))!.oauthClientDefaults).toEqual({});
    });

    it("withdrawing the placement drops the choice", async () => {
      const orgClient = await seedClient({ spaceId: null, clientId: "org-d", isDefault: true });
      await seedSpacePackage(spaceB.spaceId, INTEGRATION, { enabled: true });
      await setSpaceDefaultIntegrationClient(spaceB, INTEGRATION, AUTH_KEY, orgClient);
      expect(await choiceOf(spaceB)).toBe(orgClient);
      await db.transaction((tx) => withdrawPlacement(tx, INTEGRATION, spaceB.spaceId));
      expect(await choiceOf(spaceB)).toBeUndefined();
      expect((await listIntegrationClients(spaceB, INTEGRATION, AUTH_KEY)).default).toEqual({
        client_ref: orgClient,
        inherited: true,
      });
    });

    it("a promoted space client stays the choice of the space that chose it", async () => {
      const own = await seedClient({
        spaceId: spaceA.spaceId,
        clientId: "space-a",
        isDefault: true,
      });
      await promoteIntegrationOAuthClient(spaceA, INTEGRATION, own);
      expect(await choiceOf(spaceA)).toBe(own);
      expect((await listIntegrationClients(spaceA, INTEGRATION, AUTH_KEY)).default).toEqual({
        client_ref: own,
        inherited: false,
      });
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
          (await listIntegrationClients(owner, INTEGRATION, AUTH_KEY)).clients.map((c) => [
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
      // The space's choice names the same row, now an org client: it stays valid.
      expect(await choiceOf(spaceA)).toBe(id);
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
      expect((await listIntegrationClients(org, INTEGRATION, AUTH_KEY)).org_default_ref).toBe(
        orgDefault,
      );
      // The space still uses what it chose, now an org client that is not the org default.
      expect(await choiceOf(spaceA)).toBe(id);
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

  // PGlite runs one statement at a time: only separate PostgreSQL connections prove a lock.
  describeRequiresPostgres("one lock per org tier and auth serializes the client writes", () => {
    /** Hold the tier's lock in an open transaction until `release`; resolves the holder's pid. */
    function holdTierLock(release: Promise<void>) {
      const held = Promise.withResolvers<number>();
      const holder = db.transaction(async (tx) => {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtext(${`integration-org-clients:${ctx.orgId}:${INTEGRATION}:${AUTH_KEY}`})::bigint)`,
        );
        held.resolve(await backendPid(tx));
        await release;
      });
      return { pid: held.promise, holder };
    }

    const writers: Record<string, () => Promise<{ write: () => Promise<unknown> }>> = {
      "a first org client's create": async () => ({
        write: () =>
          createIntegrationOAuthClient(org, INTEGRATION, AUTH_KEY, {
            clientId: "c",
            clientSecret: "s",
          }),
      }),
      "an org set-default": async () => {
        await seedClient({ spaceId: null, clientId: "org-d", isDefault: true });
        const other = await seedClient({ spaceId: null, clientId: "org-o" });
        return { write: () => setOrgDefaultIntegrationClient(org, INTEGRATION, AUTH_KEY, other) };
      },
      "a space set-default": async () => {
        const orgClient = await seedClient({ spaceId: null, clientId: "org-d", isDefault: true });
        return {
          write: () => setSpaceDefaultIntegrationClient(spaceA, INTEGRATION, AUTH_KEY, orgClient),
        };
      },
      "an org client's delete": async () => {
        const only = await seedClient({ spaceId: null, clientId: "org-d", isDefault: true });
        return { write: () => deleteIntegrationOAuthClient(org, INTEGRATION, only) };
      },
      "a space client's delete": async () => {
        const own = await seedClient({ spaceId: spaceA.spaceId, clientId: "a", isDefault: true });
        return { write: () => deleteIntegrationOAuthClient(spaceA, INTEGRATION, own) };
      },
    };

    for (const [name, setup] of Object.entries(writers)) {
      it(`${name} waits on the tier lock`, async () => {
        const { write } = await setup();
        const release = Promise.withResolvers<void>();
        const { pid, holder } = holdTierLock(release.promise);
        const writing = write().then(
          () => null,
          (err: unknown) => err,
        );
        try {
          await waitsOn(await pid);
        } finally {
          release.resolve();
          await holder;
        }
        expect(await writing).toBeNull();
      });
    }

    it("concurrent first creates leave exactly one org default", async () => {
      await Promise.all(
        ["org-1", "org-2", "org-3"].map((clientId) =>
          createIntegrationOAuthClient(org, INTEGRATION, AUTH_KEY, { clientId, clientSecret: "s" }),
        ),
      );
      const rows = await db
        .select({ isDefault: integrationOauthClients.isDefault })
        .from(integrationOauthClients)
        .where(isNull(integrationOauthClients.spaceId));
      expect(rows).toHaveLength(3);
      expect(rows.filter((r) => r.isDefault)).toHaveLength(1);
    });

    it("a space set-default and the delete of the same client never leave a choice naming a deleted client", async () => {
      await seedClient({ spaceId: null, clientId: "org-d", isDefault: true });
      const target = await seedClient({ spaceId: null, clientId: "org-o" });
      const release = Promise.withResolvers<void>();
      const { pid, holder } = holdTierLock(release.promise);
      const settle = (p: Promise<unknown>) =>
        p.then(
          () => null,
          (err: unknown) => err,
        );
      const deleting = settle(deleteIntegrationOAuthClient(org, INTEGRATION, target));
      const choosing = settle(
        setSpaceDefaultIntegrationClient(spaceA, INTEGRATION, AUTH_KEY, target),
      );
      try {
        await waitsOn(await pid);
      } finally {
        release.resolve();
        await holder;
      }
      expect(await deleting).toBeNull();
      const chose = await choosing;
      // Whichever ran second sees the other's write: a 400 for a gone client, or a cleared choice.
      if (chose !== null) expect(chose).toMatchObject({ status: 400 });
      expect(await choiceOf(spaceA)).toBeUndefined();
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
