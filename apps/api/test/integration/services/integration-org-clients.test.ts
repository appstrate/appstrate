// SPDX-License-Identifier: Apache-2.0

/**
 * Integration OAuth clients by reach (#2578): a client has no home of its own; it reaches its
 * integration's home (`packages.home_space_id`), every personal space (`all_personal_spaces`), every team space (`all_team_spaces`) and/or
 * chosen team spaces. A client reaching every space can be the org default (`is_default`). A space's
 * default is its own choice, else the org default: connect, both client lists and set-default all
 * read that rule; refresh by id reads the connection's org. A platform client
 * (`SYSTEM_INTEGRATIONS`) is no tier of it: it only enters through an ADOPTING row, which is an
 * ordinary client. Narrowing a client's access (`setIntegrationOAuthClientAccess`) takes it out of
 * the spaces it leaves: choices, shares of the connections it minted, schedules.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import { db, truncateAll } from "../../helpers/db.ts";
import { createTestContext, memberContext, type TestContext } from "../../helpers/auth.ts";
import { backendPid, waitsOn } from "../../helpers/pg-locks.ts";
import { describeRequiresPostgres } from "../../helpers/tier.ts";
import {
  WHOLE_ORG_ACCESS,
  seedEndUser,
  seedOAuthClient,
  seedOrgOffer,
  seedPackage,
  seedSchedule,
  seedSpace,
  seedSpaceClientChoice,
  seedSpacePackage,
  seedUnreachableSpace,
  spaceClientChoice,
  type SeedClientAccess,
} from "../../helpers/seed.ts";
import {
  integrationConnectionShares,
  integrationConnections,
  integrationOauthClientSpaces,
  integrationOauthClients,
  integrationOrgDefaults,
  integrationPins,
  orgPackageOffers,
  packages,
  schedules,
  spacePackages,
  spaces,
} from "@appstrate/db/schema";
import { withdrawPlacement } from "../../../src/services/package-placement.ts";
import { updateSpacePackage } from "../../../src/services/space-packages.ts";
import {
  chosenSpaceIds as chosenSpaces,
  orgSpaceIds,
  seedShares,
  sharedSpaceIds as sharesOf,
  testCaller,
} from "../../helpers/connection-shares.ts";
import { getIntegrationAuthStatuses } from "../../../src/services/integration-connections.ts";
import {
  adoptSystemIntegrationClient,
  createAutoProvisionedClient,
  createIntegrationOAuthClient,
  deleteIntegrationOAuthClient,
  listIntegrationClients,
  resolveConnectClient,
  resolveIntegrationClientById,
  setIntegrationOAuthClientAccess,
  setOrgDefaultIntegrationClient,
  setSpaceDefaultIntegrationClient,
  updateIntegrationOAuthClient,
} from "../../../src/services/oauth-clients.ts";
import { ensureIntegrationOAuthClient } from "../../../src/services/integration-oauth-provisioning.ts";
import {
  isAuthConnectable,
  readOAuthClientRegistrations,
} from "../../../src/services/reconnect-methods.ts";
import type { ConnectionCaller } from "../../../src/services/connection-reach.ts";
import type { ClientGovernor } from "../../../src/services/oauth-clients.ts";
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

/** A caller holding every governance permission: the service-level stand-in for an owner. */
const FULL: ClientGovernor = { configuresOrg: true, configuresSpace: () => true };
/** Every space: the access a client serving the whole organization is created with. */
const EVERY_SPACE = { allPersonalSpaces: true, allTeamSpaces: true, spaceIds: [] };
/** A caller governing exactly `spaceIds` (`integrations:configure` there) and no organization axis. */
const governing = (...spaceIds: string[]): ClientGovernor => ({
  configuresOrg: false,
  configuresSpace: (spaceId) => spaceIds.includes(spaceId),
});

describe("integration OAuth clients by reach", () => {
  let ctx: TestContext;
  let other: TestContext;
  let org: OrgScope;
  let spaceA: SpaceScope;
  let spaceB: SpaceScope;
  let spaceC: SpaceScope;
  let otherSpace: SpaceScope;
  /** A personal space of a stranger: a space only `all_personal_spaces` reaches. */
  let personal: SpaceScope;

  beforeEach(async () => {
    await truncateAll();
    __resetSystemIntegrationsForTest();
    ctx = await createTestContext({ orgSlug: "myorg" });
    other = await createTestContext({ orgSlug: "other" });
    org = { orgId: ctx.orgId };
    spaceA = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    const b = await seedSpace({ orgId: ctx.orgId, name: "B" });
    spaceB = { orgId: ctx.orgId, spaceId: b.id };
    const c = await seedSpace({ orgId: ctx.orgId, name: "C" });
    spaceC = { orgId: ctx.orgId, spaceId: c.id };
    otherSpace = { orgId: other.orgId, spaceId: other.defaultSpaceId };
    personal = { orgId: ctx.orgId, spaceId: await seedUnreachableSpace(ctx.orgId) };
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

  /**
   * Runs `fn`, counting the SQL statements every database session prepares meanwhile and the bind
   * parameters of the largest one, of those `unbounded` does not match.
   */
  async function countStatements<T>(
    fn: () => Promise<T>,
    unbounded?: RegExp,
  ): Promise<{ count: number; maxParams: number; result: T }> {
    const session = Object.getPrototypeOf((db as unknown as { session: object }).session) as {
      prepareQuery: (...args: unknown[]) => unknown;
    };
    const prepare = session.prepareQuery;
    let count = 0;
    let maxParams = 0;
    session.prepareQuery = function (this: unknown, ...args: unknown[]) {
      count += 1;
      const query = args[0] as { sql: string; params: unknown[] };
      if (!unbounded?.test(query.sql)) maxParams = Math.max(maxParams, query.params.length);
      return prepare.apply(this, args);
    };
    try {
      const result = await fn();
      return { count, maxParams, result };
    } finally {
      session.prepareQuery = prepare;
    }
  }

  /** The space of `scope` chooses `clientId` as its default for the auth. */
  async function chooseFor(scope: SpaceScope, clientId: string): Promise<void> {
    await seedSpaceClientChoice(scope.spaceId, INTEGRATION, AUTH_KEY, clientId);
  }

  async function choiceOf(scope: SpaceScope): Promise<string | undefined> {
    return spaceClientChoice(scope.spaceId, INTEGRATION, AUTH_KEY);
  }

  /** The space's default, resolved at read time as the listing reads it. */
  async function defaultIn(scope: SpaceScope) {
    return (await listIntegrationClients(scope, INTEGRATION, AUTH_KEY, FULL, new Set<string>()))
      .default;
  }

  /**
   * A client row of the probe auth, reaching its integration's home (the default space unless
   * {@link homeIntegrationIn} moved it) and `access` beyond it (nothing by default); `isDefault` =
   * the org's flag for a client reaching every space, else the home's choice.
   */
  function seedClient(opts: {
    clientId: string;
    access?: SeedClientAccess;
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

  /** A client reaching every space of the organization: the only kind that can be its default. */
  function seedOrgClient(clientId: string, isDefault = false, orgId?: string): Promise<string> {
    return seedClient({
      clientId,
      access: WHOLE_ORG_ACCESS,
      isDefault,
      ...(orgId ? { orgId } : {}),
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

  /** The probe integration homed in `scope`'s space: its clients reach it instead of space A. */
  async function homeIntegrationIn(scope: SpaceScope): Promise<void> {
    await db
      .update(packages)
      .set({ homeSpaceId: scope.spaceId })
      .where(eq(packages.id, INTEGRATION));
  }

  /** A row adopting platform client `ref`, reaching `access` beyond the home. Returns its id. */
  function seedAdoption(opts: {
    access?: SeedClientAccess;
    isDefault?: boolean;
    ref?: string;
  }): Promise<string> {
    return seedOAuthClient({
      orgId: ctx.orgId,
      ...(opts.access ? { access: opts.access } : {}),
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
      await seedOrgClient("org-default", true);
      expect(await connectClientId(spaceA)).toBe("org-default");
      expect(await connectClientId(spaceB)).toBe("org-default");
    });

    it("a space's chosen client overrides the org default", async () => {
      await seedOrgClient("org-default", true);
      await seedClient({ clientId: "space-a", isDefault: true });
      expect(await connectClientId(spaceA)).toBe("space-a");
      expect(await connectClientId(spaceB)).toBe("org-default");
    });

    it("the org default beats a client the space did not choose", async () => {
      await seedClient({ clientId: "space-a" });
      await seedOrgClient("org-default", true);
      expect(await connectClientId(spaceA)).toBe("org-default");
    });

    it("two reaching clients, neither chosen nor the org default, leave the space without a default", async () => {
      await seedOrgClient("org-unflagged");
      await seedClient({ clientId: "space-unchosen" });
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

    it("a space may choose an org-reaching client that is not the org default", async () => {
      await seedOrgClient("org-default", true);
      const other = await seedOrgClient("org-other");
      await chooseFor(spaceA, other);
      expect(await connectClientId(spaceA)).toBe("org-other");
      expect(await connectClientId(spaceB)).toBe("org-default");
    });

    it("a client serves a space other than its integration's home only through its reach", async () => {
      // The integration homed in B with two clients: B chooses between them, A reaches neither.
      await homeIntegrationIn(spaceB);
      const ofB = await seedClient({ clientId: "space-b" });
      await seedClient({ clientId: "space-b-other" });
      await expect(connectClientId(spaceA)).rejects.toMatchObject({
        status: 409,
        code: "oauth_client_not_registered",
      });
      await expect(connectClientId(spaceB)).rejects.toMatchObject({
        status: 409,
        code: "oauth_client_default_missing",
      });
      await chooseFor(spaceB, ofB);
      expect(await connectClientId(spaceB)).toBe("space-b");
      // Reaching A as a chosen space, the only client there: A connects with it.
      await db
        .insert(integrationOauthClientSpaces)
        .values({ clientId: ofB, spaceId: spaceA.spaceId, orgId: ctx.orgId });
      expect(await connectClientId(spaceA)).toBe("space-b");
    });

    it("a platform client nobody adopted is not connectable (refused as for no client)", async () => {
      seedSystemClient();
      await expect(connectClientId(spaceA)).rejects.toMatchObject({ status: 409 });
    });

    it("an org adoption is inherited by the spaces: they connect with the PLATFORM client_id", async () => {
      seedSystemClient();
      await seedAdoption({ access: WHOLE_ORG_ACCESS, isDefault: true });
      expect(await connectClientId(spaceA)).toBe("sys-client");
      expect(await connectClientId(spaceB)).toBe("sys-client");
      // A chosen client still overrides the inherited org adoption.
      await seedClient({ clientId: "space-a", isDefault: true });
      expect(await connectClientId(spaceA)).toBe("space-a");
      expect(await connectClientId(spaceB)).toBe("sys-client");
    });

    it("an org adoption does not reach another org", async () => {
      seedSystemClient();
      await seedAdoption({ access: WHOLE_ORG_ACCESS, isDefault: true });
      await expect(connectClientId(otherSpace)).rejects.toMatchObject({ status: 409 });
    });

    it("never inherits another org's clients", async () => {
      await seedOrgClient("org-default", true);
      await expect(connectClientId(otherSpace)).rejects.toMatchObject({ status: 409 });
    });
  });

  describe("refresh by client_ref", () => {
    const resolveFor = (id: string, scope: { orgId: string }) =>
      resolveIntegrationClientById(id, scope, INTEGRATION, AUTH_KEY, undefined);

    it("resolves any client of the org, whatever it reaches", async () => {
      const wholeOrg = await seedOrgClient("org-client", true);
      const homeB = await seedClient({
        clientId: "space-b",
        access: { spaceIds: [spaceB.spaceId] },
      });
      expect(await resolveFor(wholeOrg, org)).toMatchObject({
        clientId: "org-client",
        clientSecret: "org-client-secret",
      });
      // Where a connection serves is bounded by its client's reach, not by this read.
      expect(await resolveFor(homeB, org)).toMatchObject({ clientId: "space-b" });
    });

    it("does not resolve a client of another org, nor under another integration", async () => {
      const foreign = await seedOrgClient("foreign", true, other.orgId);
      const own = await seedOrgClient("org-client", true);
      expect(await resolveFor(foreign, org)).toBeNull();
      expect(await resolveFor(own, otherSpace)).toBeNull();
      expect(await resolveIntegrationClientById(own, org, REMOTE, AUTH_KEY, undefined)).toBeNull();
    });
  });

  describe("lists", () => {
    const rows = (listed: Awaited<ReturnType<typeof listIntegrationClients>>) =>
      listed.clients.map((c) => c.client_ref).sort();
    /** Every space of the org, as a caller seeing them all hands them to the org list. */
    const allSpaces = () => new Set([spaceA.spaceId, spaceB.spaceId, spaceC.spaceId]);

    it("org list: every client of the org whatever its reach, and nothing declared but unadopted", async () => {
      seedSystemClient(true);
      // Declared but unadopted: nothing is listed.
      expect(
        await listIntegrationClients(org, INTEGRATION, AUTH_KEY, FULL, new Set<string>()),
      ).toEqual({
        clients: [],
        default: null,
        automatic: null,
        org_default_ref: null,
      });
      const orgRow = await seedOrgClient("org-client", true);
      const adopted = await seedAdoption({ access: WHOLE_ORG_ACCESS });
      const homeA = await seedClient({ clientId: "space-a", isDefault: true });
      const homeB = await seedClient({
        clientId: "space-b",
        access: { spaceIds: [spaceC.spaceId] },
      });
      const listed = await listIntegrationClients(org, INTEGRATION, AUTH_KEY, FULL, allSpaces());
      expect(rows(listed)).toEqual([orgRow, adopted, homeA, homeB].sort());
      expect(listed.default).toEqual({ client_ref: orgRow, inherited: false });
      expect(listed.org_default_ref).toBe(orgRow);
      expect(listed.clients.find((c) => c.client_ref === homeB)).toMatchObject({
        access: { all_personal_spaces: false, all_team_spaces: false, space_ids: [spaceC.spaceId] },
      });
      expect(listed.clients[0]).not.toHaveProperty("is_default");
      expect(listed.clients[0]).not.toHaveProperty("home_space_id");
    });

    it("org list: each client names the spaces that chose it, not the ones inheriting it", async () => {
      const orgDefault = await seedOrgClient("org-d", true);
      const orgOther = await seedOrgClient("org-o");
      await chooseFor(spaceA, orgOther);
      const own = await seedClient({ clientId: "space-b", access: { spaceIds: [spaceB.spaceId] } });
      await chooseFor(spaceB, own);
      const listed = await listIntegrationClients(org, INTEGRATION, AUTH_KEY, FULL, allSpaces());
      const byRef = new Map(listed.clients.map((c) => [c.client_ref, c.default_in_space_ids]));
      expect(byRef.get(orgDefault)).toEqual([]);
      expect(byRef.get(orgOther)).toEqual([spaceA.spaceId]);
      // A client of narrower reach is on the org list too, naming the space that chose it.
      expect(byRef.get(own)).toEqual([spaceB.spaceId]);
    });

    it("org list: names only the choosing spaces among those the caller sees", async () => {
      await seedOrgClient("org-d", true);
      const orgOther = await seedOrgClient("org-o");
      await chooseFor(spaceA, orgOther);
      await chooseFor(spaceB, orgOther);
      const seenOf = async (seen: Set<string>) =>
        (await listIntegrationClients(org, INTEGRATION, AUTH_KEY, FULL, seen)).clients.find(
          (c) => c.client_ref === orgOther,
        )!.default_in_space_ids;
      expect(await seenOf(allSpaces())).toEqual([spaceA.spaceId, spaceB.spaceId].sort());
      expect(await seenOf(new Set([spaceB.spaceId]))).toEqual([spaceB.spaceId]);
      expect(await seenOf(new Set())).toEqual([]);
    });

    it("space list: only the clients reaching the space, its choice the default", async () => {
      seedSystemClient();
      const orgDefault = await seedOrgClient("org-d", true);
      const orgOther = await seedOrgClient("org-o");
      const own = await seedClient({ clientId: "space-a", isDefault: true });
      const ofB = await seedClient({ clientId: "space-b", access: { spaceIds: [spaceB.spaceId] } });
      const teamsOnly = await seedClient({ clientId: "teams", access: { allTeamSpaces: true } });
      const chosenC = await seedClient({
        clientId: "chosen-c",
        access: { spaceIds: [spaceC.spaceId] },
      });

      const a = await listIntegrationClients(
        spaceA,
        INTEGRATION,
        AUTH_KEY,
        FULL,
        new Set<string>(),
      );
      // A is the integration's home: every client of it reaches A.
      expect(rows(a)).toEqual([orgDefault, orgOther, own, ofB, teamsOnly, chosenC].sort());
      expect(a.default).toEqual({ client_ref: own, inherited: false });
      expect(a.org_default_ref).toBe(orgDefault);
      expect(a.clients[0]).not.toHaveProperty("default_in_space_ids");
      const b = await listIntegrationClients(
        spaceB,
        INTEGRATION,
        AUTH_KEY,
        FULL,
        new Set<string>(),
      );
      expect(rows(b)).toEqual([orgDefault, orgOther, ofB, teamsOnly].sort());
      expect(b.default).toEqual({ client_ref: orgDefault, inherited: true });
      const c = await listIntegrationClients(
        spaceC,
        INTEGRATION,
        AUTH_KEY,
        FULL,
        new Set<string>(),
      );
      expect(rows(c)).toEqual([orgDefault, orgOther, teamsOnly, chosenC].sort());
      // A personal space is reached by `all_personal_spaces` clients only.
      const p = await listIntegrationClients(
        personal,
        INTEGRATION,
        AUTH_KEY,
        FULL,
        new Set<string>(),
      );
      expect(rows(p)).toEqual([orgDefault, orgOther].sort());
    });

    it("space list: a client reaching a personal space through its axis, and a personal home", async () => {
      await homeIntegrationIn(personal);
      const personalAxis = await seedClient({
        clientId: "p-all",
        access: { allPersonalSpaces: true },
      });
      const personalHome = await seedClient({ clientId: "p-home" });
      expect(
        rows(
          await listIntegrationClients(personal, INTEGRATION, AUTH_KEY, FULL, new Set<string>()),
        ),
      ).toEqual([personalAxis, personalHome].sort());
      expect(
        rows(await listIntegrationClients(spaceB, INTEGRATION, AUTH_KEY, FULL, new Set<string>())),
      ).toEqual([]);
    });

    it("space list: an own client the space did not choose is not the default", async () => {
      await seedClient({ clientId: "space-a" });
      await seedOrgClient("org-o");
      const listed = await listIntegrationClients(
        spaceA,
        INTEGRATION,
        AUTH_KEY,
        FULL,
        new Set<string>(),
      );
      expect(listed.default).toBeNull();
      expect(listed.org_default_ref).toBeNull();
    });

    it("space list: each client's actions follow the caller's governance of its integration", async () => {
      const wholeOrg = await seedOrgClient("org-d", true);
      const homeA = await seedClient({ clientId: "space-a" });
      const chosenB = await seedClient({
        clientId: "space-b",
        access: { spaceIds: [spaceB.spaceId] },
      });
      const adopted = await seedAdoption({ ref: SYSTEM_ID });
      seedSystemClient();
      const auto = await seedOAuthClient({
        orgId: ctx.orgId,
        integrationId: INTEGRATION,
        authKey: AUTH_KEY,
        access: WHOLE_ORG_ACCESS,
        autoProvisioned: true,
        clientId: "dcr",
      });
      const actionsOf = async (governor: ClientGovernor) =>
        Object.fromEntries(
          (
            await listIntegrationClients(spaceA, INTEGRATION, AUTH_KEY, governor, new Set<string>())
          ).clients.map((c) => [c.client_ref, c.allowed_actions as string[]]),
        );
      const all = ["edit", "delete", "manage_access"];
      const none: string[] = [];

      expect(await actionsOf(FULL)).toEqual({
        [wholeOrg]: all,
        [homeA]: all,
        [chosenB]: all,
        // An adoption holds no setting of its own: governed, never edited.
        [adopted]: ["delete", "manage_access"],
        // A machine client: never edited, its reach never changes, only the org deletes it.
        [auto]: ["delete"],
      });
      // A governor of the integration's home A governs its clients, chosen spaces included, not
      // an org axis.
      expect(await actionsOf(governing(spaceA.spaceId))).toEqual({
        [wholeOrg]: none,
        [homeA]: all,
        [chosenB]: all,
        [adopted]: ["delete", "manage_access"],
        [auto]: none,
      });
      // A governor of a chosen space B, not of the home, governs none of them.
      expect(await actionsOf(governing(spaceB.spaceId))).toEqual({
        [wholeOrg]: none,
        [homeA]: none,
        [chosenB]: none,
        [adopted]: none,
        [auto]: none,
      });
      expect(await actionsOf(governing())).toEqual({
        [wholeOrg]: none,
        [homeA]: none,
        [chosenB]: none,
        [adopted]: none,
        [auto]: none,
      });
    });
  });

  describe("set default", () => {
    async function spaceDefault(): Promise<string | undefined> {
      return (await listIntegrationClients(spaceA, INTEGRATION, AUTH_KEY, FULL, new Set<string>()))
        .default?.client_ref;
    }

    it("space: chooses an org-reaching client, then its own, then null inherits", async () => {
      const orgDefault = await seedOrgClient("org-d", true);
      const orgOther = await seedOrgClient("org-o");
      const own = await seedClient({ clientId: "space-a", isDefault: true });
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

    it("space: `automatic` names what the space resolves to without its own choice", async () => {
      const listA = () =>
        listIntegrationClients(spaceA, INTEGRATION, AUTH_KEY, FULL, new Set<string>());
      const orgDefault = await seedOrgClient("org-d", true);
      const orgOther = await seedOrgClient("org-o");
      await setSpaceDefaultIntegrationClient(spaceA, INTEGRATION, AUTH_KEY, orgOther);
      const chosen = await listA();
      expect(chosen.default).toEqual({ client_ref: orgOther, inherited: false });
      expect(chosen.automatic).toEqual({ client_ref: orgDefault });
      await setSpaceDefaultIntegrationClient(spaceA, INTEGRATION, AUTH_KEY, null);
      expect((await listA()).automatic).toEqual({ client_ref: orgDefault });
      expect(
        (await listIntegrationClients(org, INTEGRATION, AUTH_KEY, FULL, new Set<string>()))
          .automatic,
      ).toBeNull();
    });

    it("space: a client is chosen once it reaches the space, and is a 400 before", async () => {
      await seedOrgClient("org-d", true);
      await homeIntegrationIn(spaceB);
      await seedSpacePackage(spaceA.spaceId, INTEGRATION);
      const ofB = await seedClient({ clientId: "space-b" });
      await expect(
        setSpaceDefaultIntegrationClient(spaceA, INTEGRATION, AUTH_KEY, ofB),
      ).rejects.toMatchObject({ status: 400 });
      await db
        .insert(integrationOauthClientSpaces)
        .values({ clientId: ofB, spaceId: spaceA.spaceId, orgId: ctx.orgId });
      await setSpaceDefaultIntegrationClient(spaceA, INTEGRATION, AUTH_KEY, ofB);
      expect(await choiceOf(spaceA)).toBe(ofB);
    });

    it("space: an unknown ref is a 400", async () => {
      await seedOrgClient("org-d", true);
      for (const ref of [crypto.randomUUID(), "does-not-exist"]) {
        await expect(
          setSpaceDefaultIntegrationClient(spaceA, INTEGRATION, AUTH_KEY, ref),
        ).rejects.toMatchObject({ status: 400 });
      }
    });

    it("space: an auto-provisioned client cannot be chosen", async () => {
      const dcr = await seedClient({
        clientId: "dcr",
        access: WHOLE_ORG_ACCESS,
        autoProvisioned: true,
      });
      await expect(
        setSpaceDefaultIntegrationClient(spaceA, INTEGRATION, AUTH_KEY, dcr),
      ).rejects.toMatchObject({ status: 400 });
    });

    it("space: chooses an org adoption, writing no row but its choice", async () => {
      seedSystemClient();
      const adoption = await seedAdoption({ access: WHOLE_ORG_ACCESS, isDefault: true });
      await seedSpacePackage(spaceA.spaceId, INTEGRATION);
      await setSpaceDefaultIntegrationClient(spaceA, INTEGRATION, AUTH_KEY, adoption);
      expect(await choiceOf(spaceA)).toBe(adoption);
      const rowsInDb = await db
        .select({ id: integrationOauthClients.id })
        .from(integrationOauthClients);
      expect(rowsInDb).toEqual([{ id: adoption }]);
    });

    it("space: an org adoption is refused 409 while its platform client is absent from the deployment", async () => {
      seedSystemClient();
      const adoption = await seedAdoption({ access: WHOLE_ORG_ACCESS, isDefault: true });
      __resetSystemIntegrationsForTest();
      await expect(
        setSpaceDefaultIntegrationClient(spaceA, INTEGRATION, AUTH_KEY, adoption),
      ).rejects.toMatchObject({ status: 409, code: "system_client_unavailable" });
    });

    it("org: flags a client reaching every space; an org adoption can take the default too", async () => {
      seedSystemClient();
      const first = (
        await createIntegrationOAuthClient(
          spaceA,
          INTEGRATION,
          AUTH_KEY,
          {
            clientId: "org-1",
            clientSecret: "s1",
          },
          { governor: FULL, access: EVERY_SPACE },
        )
      ).id;
      const second = (
        await createIntegrationOAuthClient(
          spaceA,
          INTEGRATION,
          AUTH_KEY,
          {
            clientId: "org-2",
            clientSecret: "s2",
          },
          { governor: FULL, access: EVERY_SPACE },
        )
      ).id;
      const adopted = (
        await adoptSystemIntegrationClient(spaceA, INTEGRATION, AUTH_KEY, SYSTEM_ID, {
          governor: FULL,
          access: { ...WHOLE_ORG_ACCESS, spaceIds: [] },
        })
      ).id;
      const orgDefault = async () =>
        (await listIntegrationClients(org, INTEGRATION, AUTH_KEY, FULL, new Set<string>()))
          .org_default_ref;
      expect(await orgDefault()).toBe(first);
      await setOrgDefaultIntegrationClient(org, INTEGRATION, AUTH_KEY, second, new Set<string>());
      expect(await orgDefault()).toBe(second);
      await setOrgDefaultIntegrationClient(org, INTEGRATION, AUTH_KEY, adopted, new Set<string>());
      expect(await orgDefault()).toBe(adopted);
      // The org default moved; spaceB (no choice) inherits it.
      expect(
        (await listIntegrationClients(spaceB, INTEGRATION, AUTH_KEY, FULL, new Set<string>()))
          .default?.client_ref,
      ).toBe(adopted);
    });

    it("a client deleted before the default is set is a 400, never a 500", async () => {
      const orgDefault = await seedOrgClient("org-a", true);
      const gone = await seedOrgClient("org-b");
      const own = await seedClient({ clientId: "space-a" });
      await deleteIntegrationOAuthClient(
        ctx.orgId,
        INTEGRATION,
        gone,
        FULL,
        await orgSpaceIds(ctx.orgId),
      );
      await deleteIntegrationOAuthClient(
        ctx.orgId,
        INTEGRATION,
        own,
        FULL,
        await orgSpaceIds(ctx.orgId),
      );
      for (const ref of [gone, own]) {
        await expect(
          setSpaceDefaultIntegrationClient(spaceA, INTEGRATION, AUTH_KEY, ref),
        ).rejects.toMatchObject({ status: 400 });
      }
      await expect(
        setOrgDefaultIntegrationClient(org, INTEGRATION, AUTH_KEY, gone, new Set<string>()),
      ).rejects.toMatchObject({ status: 400 });
      // The org default is untouched by the refused call.
      const flagged = await db
        .select({ id: integrationOauthClients.id })
        .from(integrationOauthClients)
        .where(eq(integrationOauthClients.isDefault, true));
      expect(flagged.map((r) => r.id)).toEqual([orgDefault]);
    });

    it("org: a bare platform client id is a 400 (a row UUID only)", async () => {
      seedSystemClient(true);
      await seedOrgClient("org-client", true);
      await seedAdoption({ access: WHOLE_ORG_ACCESS });
      for (const ref of [SYSTEM_ID, SYSTEM_ID_2]) {
        await expect(
          setOrgDefaultIntegrationClient(org, INTEGRATION, AUTH_KEY, ref, new Set<string>()),
        ).rejects.toMatchObject({ status: 400 });
      }
    });

    it("org: a client that does not reach every space, or an unknown ref, is a 400", async () => {
      await seedOrgClient("org-d", true);
      const homeOnly = await seedClient({ clientId: "space-a", isDefault: true });
      const teamsOnly = await seedClient({ clientId: "teams", access: { allTeamSpaces: true } });
      const personalOnly = await seedClient({
        clientId: "personal",
        access: { allPersonalSpaces: true },
      });
      const chosen = await seedClient({
        clientId: "chosen",
        access: { spaceIds: [spaceB.spaceId] },
      });
      for (const ref of [homeOnly, teamsOnly, personalOnly, chosen, "does-not-exist"]) {
        await expect(
          setOrgDefaultIntegrationClient(org, INTEGRATION, AUTH_KEY, ref, new Set<string>()),
        ).rejects.toMatchObject({ status: 400 });
      }
    });
  });

  describe("a new client: the org flag, and no space choice written", () => {
    it("org: the first manual client reaching every space is flagged, the next ones are not", async () => {
      const first = await createIntegrationOAuthClient(
        spaceA,
        INTEGRATION,
        AUTH_KEY,
        {
          clientId: "org-1",
          clientSecret: "s1",
        },
        { governor: FULL, access: EVERY_SPACE },
      );
      const second = await createIntegrationOAuthClient(
        spaceA,
        INTEGRATION,
        AUTH_KEY,
        {
          clientId: "org-2",
          clientSecret: "s2",
        },
        { governor: FULL, access: EVERY_SPACE },
      );
      expect(first.isDefault).toBe(true);
      expect(second.isDefault).toBe(false);
    });

    it("space: a new own client writes no choice; the space inherits the org default reaching it", async () => {
      const orgDefault = await seedOrgClient("org-d", true);
      const first = await createIntegrationOAuthClient(
        spaceA,
        INTEGRATION,
        AUTH_KEY,
        { clientId: "space-1", clientSecret: "s1" },
        { governor: FULL },
      );
      expect(first).toMatchObject({
        isDefault: false,
        integrationHomeSpaceId: spaceA.spaceId,
        access: { allPersonalSpaces: false, allTeamSpaces: false, spaceIds: [] },
      });
      expect(await choiceOf(spaceA)).toBeUndefined();
      expect(await defaultIn(spaceA)).toEqual({ client_ref: orgDefault, inherited: true });
    });

    it("space: a client created in a space with the whole-org access becomes the org default when there is none", async () => {
      const created = await createIntegrationOAuthClient(
        spaceA,
        INTEGRATION,
        AUTH_KEY,
        { clientId: "wide", clientSecret: "s" },
        { access: { allPersonalSpaces: true, allTeamSpaces: true, spaceIds: [] }, governor: FULL },
      );
      expect(created).toMatchObject({ isDefault: true, integrationHomeSpaceId: spaceA.spaceId });
    });

    it("a new client is the default of every space it alone reaches, with nothing written", async () => {
      await seedSpacePackage(spaceB.spaceId, INTEGRATION);
      await seedSpacePackage(spaceC.spaceId, INTEGRATION);
      const first = await createIntegrationOAuthClient(
        spaceA,
        INTEGRATION,
        AUTH_KEY,
        { clientId: "teams", clientSecret: "s" },
        { access: { allPersonalSpaces: false, allTeamSpaces: true, spaceIds: [] }, governor: FULL },
      );
      expect(first.access.spaceIds).toEqual([]);
      for (const scope of [spaceA, spaceB, spaceC]) {
        expect(await choiceOf(scope)).toBeUndefined();
        expect(await defaultIn(scope)).toEqual({ client_ref: first.id, inherited: true });
      }
      // The same for a team space created afterwards.
      const later = {
        orgId: ctx.orgId,
        spaceId: (await seedSpace({ orgId: ctx.orgId, name: "D" })).id,
      };
      await seedSpacePackage(later.spaceId, INTEGRATION);
      expect(await defaultIn(later)).toEqual({ client_ref: first.id, inherited: true });
      expect(await connectClientId(later)).toBe("teams");
    });

    it("a personal space created after a client reaching every personal space connects through it", async () => {
      await createIntegrationOAuthClient(
        spaceA,
        INTEGRATION,
        AUTH_KEY,
        { clientId: "personal", clientSecret: "s" },
        { access: { allPersonalSpaces: true, allTeamSpaces: false, spaceIds: [] }, governor: FULL },
      );
      const later = { orgId: ctx.orgId, spaceId: await seedUnreachableSpace(ctx.orgId, "Later") };
      await seedSpacePackage(later.spaceId, INTEGRATION);
      expect(await choiceOf(later)).toBeUndefined();
      expect(await connectClientId(later)).toBe("personal");
    });

    it("an org default reaching a space wins over another client reaching it", async () => {
      await seedSpacePackage(spaceB.spaceId, INTEGRATION);
      const orgDefault = await seedOrgClient("org-d", true);
      await createIntegrationOAuthClient(
        spaceB,
        INTEGRATION,
        AUTH_KEY,
        { clientId: "teams-c", clientSecret: "s" },
        { access: { allPersonalSpaces: false, allTeamSpaces: true, spaceIds: [] }, governor: FULL },
      );
      expect(await choiceOf(spaceB)).toBeUndefined();
      expect(await defaultIn(spaceB)).toEqual({ client_ref: orgDefault, inherited: true });
      expect(await connectClientId(spaceB)).toBe("org-d");
    });

    it("space: an adopted platform client alone in a space is its default", async () => {
      seedSystemClient();
      const adopted = await adoptSystemIntegrationClient(spaceA, INTEGRATION, AUTH_KEY, SYSTEM_ID, {
        governor: FULL,
      });
      expect(await choiceOf(spaceA)).toBeUndefined();
      expect(await defaultIn(spaceA)).toEqual({ client_ref: adopted.id, inherited: true });
    });

    it("an auto-provisioned client is never a default, and reaches every space", async () => {
      const dcr = await createAutoProvisionedClient(
        org,
        REMOTE,
        "oauth",
        { clientId: "dcr", clientSecret: "", tokenEndpointAuthMethod: "none" },
        null,
      );
      expect(dcr).toMatchObject({
        integrationHomeSpaceId: spaceA.spaceId,
        isDefault: false,
        access: { allPersonalSpaces: true, allTeamSpaces: true, spaceIds: [] },
      });
    });
  });

  describe("create guards", () => {
    it("a client reaching every space is the org default; one created in a space afterwards writes no choice", async () => {
      const client = await createIntegrationOAuthClient(
        spaceA,
        INTEGRATION,
        AUTH_KEY,
        {
          clientId: "org-1",
          clientSecret: "s1",
        },
        { governor: FULL, access: EVERY_SPACE },
      );
      expect(client).toMatchObject({
        integrationHomeSpaceId: spaceA.spaceId,
        access: { allPersonalSpaces: true, allTeamSpaces: true },
        isDefault: true,
        client_id: "org-1",
      });
      // A client created in a space afterwards writes no choice: the space keeps inheriting.
      const own = await createIntegrationOAuthClient(
        spaceA,
        INTEGRATION,
        AUTH_KEY,
        {
          clientId: "space-a",
          clientSecret: "sa",
        },
        { governor: FULL },
      );
      expect(own.isDefault).toBe(false);
      expect(await choiceOf(spaceA)).toBeUndefined();
      expect(await defaultIn(spaceA)).toEqual({ client_ref: client.id, inherited: true });
    });

    it("rejects a non-oauth2 auth", async () => {
      await expect(
        createIntegrationOAuthClient(
          spaceA,
          INTEGRATION,
          "key",
          { clientId: "x", clientSecret: "s" },
          { governor: FULL, access: EVERY_SPACE },
        ),
      ).rejects.toMatchObject({ status: 400 });
    });

    it("rejects a manual client on an auto-provisioned (DCR/CIMD) auth", async () => {
      await expect(
        createIntegrationOAuthClient(
          spaceA,
          REMOTE,
          "oauth",
          { clientId: "x", clientSecret: "s" },
          { governor: FULL, access: EVERY_SPACE },
        ),
      ).rejects.toMatchObject({ status: 400 });
      // The DCR path itself registers its client for the organization.
      const dcr = await createAutoProvisionedClient(
        org,
        REMOTE,
        "oauth",
        { clientId: "dcr", clientSecret: "", tokenEndpointAuthMethod: "none" },
        null,
      );
      // A machine client is found by its issuer, never the default.
      expect(dcr).toMatchObject({ autoProvisioned: true, isDefault: false });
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
      await expect(
        adoptSystemIntegrationClient(spaceA, INTEGRATION, "key", "key-sys", { governor: FULL }),
      ).rejects.toMatchObject({ status: 400, message: expect.stringContaining("not oauth2") });
      await expect(
        adoptSystemIntegrationClient(spaceA, REMOTE, "oauth", "remote-sys", { governor: FULL }),
      ).rejects.toMatchObject({
        status: 400,
        message: expect.stringContaining("provisions its OAuth client automatically"),
      });
      expect(await db.select().from(integrationOauthClients)).toHaveLength(0);
      // The same client on a classic oauth2 auth is adoptable.
      const adopted = await adoptSystemIntegrationClient(spaceA, INTEGRATION, AUTH_KEY, SYSTEM_ID, {
        governor: FULL,
      });
      expect(adopted.system_client_ref).toBe(SYSTEM_ID);
    });

    it("an organization adopts a given platform client once (409 system_client_already_adopted)", async () => {
      seedSystemClient();
      await seedSpacePackage(spaceB.spaceId, INTEGRATION);
      await adoptSystemIntegrationClient(spaceA, INTEGRATION, AUTH_KEY, SYSTEM_ID, {
        governor: FULL,
      });
      for (const scope of [spaceA, spaceB]) {
        await expect(
          adoptSystemIntegrationClient(scope, INTEGRATION, AUTH_KEY, SYSTEM_ID, { governor: FULL }),
        ).rejects.toMatchObject({ status: 409, code: "system_client_already_adopted" });
      }
      expect(await db.select().from(integrationOauthClients)).toHaveLength(1);
    });

    it("rejects an integration of another org", async () => {
      await expect(
        createIntegrationOAuthClient(
          spaceA,
          "@other/probe",
          AUTH_KEY,
          {
            clientId: "x",
            clientSecret: "s",
          },
          { governor: FULL, access: EVERY_SPACE },
        ),
      ).rejects.toMatchObject({ status: 404 });
    });

    it("governs the access it is created with: the org axis, and the home's governors", async () => {
      const create = (governor: ClientGovernor, access: SeedClientAccess) =>
        createIntegrationOAuthClient(
          spaceA,
          INTEGRATION,
          AUTH_KEY,
          { clientId: "x", clientSecret: "s" },
          {
            access: {
              allPersonalSpaces: access.allPersonalSpaces ?? false,
              allTeamSpaces: access.allTeamSpaces ?? false,
              spaceIds: [],
            },
            governor,
          },
        );
      const homeAdmin = governing(spaceA.spaceId);
      await expect(create(homeAdmin, { allTeamSpaces: true })).rejects.toMatchObject({
        status: 403,
      });
      await expect(create(homeAdmin, { allPersonalSpaces: true })).rejects.toMatchObject({
        status: 403,
      });
      await expect(create(governing(spaceB.spaceId), {})).rejects.toMatchObject({ status: 403 });
      expect(await db.select().from(integrationOauthClients)).toHaveLength(0);
      expect(await create(homeAdmin, {})).toMatchObject({ access: { spaceIds: [] } });
    });

    it("an organization integration's client is created by its home's governor from any space it is placed in", async () => {
      await seedSpacePackage(spaceB.spaceId, INTEGRATION);
      const seen = await orgSpaceIds(ctx.orgId);
      const create = (governor: ClientGovernor, spaceIds: string[] = []) =>
        createIntegrationOAuthClient(
          spaceB,
          INTEGRATION,
          AUTH_KEY,
          { clientId: `x-${spaceIds.length}`, clientSecret: "s" },
          {
            governor,
            seen,
            ...(spaceIds.length > 0
              ? { access: { allPersonalSpaces: false, allTeamSpaces: false, spaceIds } }
              : {}),
          },
        );
      // Configuring the request space B is not governing the integration homed in A.
      await expect(create(governing(spaceB.spaceId))).rejects.toMatchObject({ status: 403 });
      const homeOnly = await create(governing(spaceA.spaceId));
      // Created without access: the integration's home alone, not the space it was asked from.
      expect(homeOnly).toMatchObject({
        integrationHomeSpaceId: spaceA.spaceId,
        access: { allPersonalSpaces: false, allTeamSpaces: false, spaceIds: [] },
      });
      const reached = async (scope: SpaceScope) =>
        (
          await listIntegrationClients(scope, INTEGRATION, AUTH_KEY, FULL, new Set<string>())
        ).clients.map((c) => c.client_ref);
      expect(await reached(spaceA)).toEqual([homeOnly.id]);
      expect(await reached(spaceB)).toEqual([]);
      // A chosen space needs no permission there: the home's governor alone decides.
      const chosen = await create(governing(spaceA.spaceId), [spaceC.spaceId]);
      expect(chosen.access.spaceIds).toEqual([spaceC.spaceId]);
    });

    it("a system integration's clients are governed by the organization alone and reach every space by default", async () => {
      const SYSTEM_INTEGRATION = "@appstrate/probe-system";
      await seedPackage({
        id: SYSTEM_INTEGRATION,
        orgId: null,
        type: "integration",
        source: "system",
        draftManifest: probeManifest(SYSTEM_INTEGRATION),
      });
      const seen = await orgSpaceIds(ctx.orgId);
      const create = (governor: ClientGovernor, spaceIds?: string[]) =>
        createIntegrationOAuthClient(
          spaceA,
          SYSTEM_INTEGRATION,
          AUTH_KEY,
          { clientId: `sys-${spaceIds?.length ?? "all"}`, clientSecret: "s" },
          {
            governor,
            seen,
            ...(spaceIds
              ? { access: { allPersonalSpaces: false, allTeamSpaces: false, spaceIds } }
              : {}),
          },
        );
      const orgOnly: ClientGovernor = { configuresOrg: true, configuresSpace: () => false };
      // Every space governor, no organization: refused, with or without an axis.
      const everySpace: ClientGovernor = { configuresOrg: false, configuresSpace: () => true };
      await expect(create(everySpace)).rejects.toMatchObject({ status: 403 });
      await expect(create(everySpace, [spaceB.spaceId])).rejects.toMatchObject({ status: 403 });
      expect(await db.select().from(integrationOauthClients)).toHaveLength(0);
      expect(await create(orgOnly)).toMatchObject({
        integrationHomeSpaceId: null,
        isDefault: true,
        access: { allPersonalSpaces: true, allTeamSpaces: true, spaceIds: [] },
      });
      expect((await create(orgOnly, [spaceB.spaceId])).access.spaceIds).toEqual([spaceB.spaceId]);
    });

    it("a system integration's client must reach a space: an empty access is a 400 at create (adoption's too) and access change", async () => {
      const SYSTEM_INTEGRATION = "@appstrate/probe-system";
      await seedPackage({
        id: SYSTEM_INTEGRATION,
        orgId: null,
        type: "integration",
        source: "system",
        draftManifest: probeManifest(SYSTEM_INTEGRATION),
      });
      const seen = await orgSpaceIds(ctx.orgId);
      const NOTHING = { allPersonalSpaces: false, allTeamSpaces: false, spaceIds: [] };
      await expect(
        createIntegrationOAuthClient(
          spaceA,
          SYSTEM_INTEGRATION,
          AUTH_KEY,
          { clientId: "empty", clientSecret: "s" },
          { governor: FULL, seen, access: NOTHING },
        ),
      ).rejects.toMatchObject({ status: 400, code: "validation_failed" });
      expect(await db.select().from(integrationOauthClients)).toHaveLength(0);
      const client = await createIntegrationOAuthClient(
        spaceA,
        SYSTEM_INTEGRATION,
        AUTH_KEY,
        { clientId: "b", clientSecret: "s" },
        { governor: FULL, seen, access: { ...NOTHING, spaceIds: [spaceB.spaceId] } },
      );
      await expect(
        setIntegrationOAuthClientAccess(
          ctx.orgId,
          SYSTEM_INTEGRATION,
          client.id,
          NOTHING,
          FULL,
          seen,
        ),
      ).rejects.toMatchObject({ status: 400, code: "validation_failed" });
      expect(
        await db
          .select({ spaceId: integrationOauthClientSpaces.spaceId })
          .from(integrationOauthClientSpaces)
          .where(eq(integrationOauthClientSpaces.clientId, client.id)),
      ).toEqual([{ spaceId: spaceB.spaceId }]);
    });

    it("a system integration's client orphaned by the deletion of its chosen spaces stays an organization administrator's to fix or delete", async () => {
      const SYSTEM_INTEGRATION = "@appstrate/probe-system";
      await seedPackage({
        id: SYSTEM_INTEGRATION,
        orgId: null,
        type: "integration",
        source: "system",
        draftManifest: probeManifest(SYSTEM_INTEGRATION),
      });
      const seen = await orgSpaceIds(ctx.orgId);
      const orphan = await seedOAuthClient({
        orgId: ctx.orgId,
        integrationId: SYSTEM_INTEGRATION,
        authKey: AUTH_KEY,
        clientId: "orphan",
        access: { allPersonalSpaces: false, allTeamSpaces: false, spaceIds: [] },
      });
      // A space governor seeing every space does not see a client reaching none of them.
      const spaceGovernor: ClientGovernor = { configuresOrg: false, configuresSpace: () => true };
      await expect(
        setIntegrationOAuthClientAccess(
          ctx.orgId,
          SYSTEM_INTEGRATION,
          orphan,
          EVERY_SPACE,
          spaceGovernor,
          seen,
        ),
      ).rejects.toMatchObject({ status: 404 });
      await expect(
        deleteIntegrationOAuthClient(ctx.orgId, SYSTEM_INTEGRATION, orphan, spaceGovernor, seen),
      ).rejects.toMatchObject({ status: 404 });
      // The organization administrator sees it, as the organization's list shows it.
      const orgAdmin: ClientGovernor = { configuresOrg: true, configuresSpace: () => false };
      const fixed = await setIntegrationOAuthClientAccess(
        ctx.orgId,
        SYSTEM_INTEGRATION,
        orphan,
        { allPersonalSpaces: false, allTeamSpaces: false, spaceIds: [spaceB.spaceId] },
        orgAdmin,
        seen,
      );
      expect(fixed.entered).toEqual([spaceB.spaceId]);
      await db
        .delete(integrationOauthClientSpaces)
        .where(eq(integrationOauthClientSpaces.clientId, orphan));
      await deleteIntegrationOAuthClient(
        ctx.orgId,
        SYSTEM_INTEGRATION,
        orphan,
        orgAdmin,
        new Set(),
      );
      expect(
        await db
          .select()
          .from(integrationOauthClients)
          .where(eq(integrationOauthClients.id, orphan)),
      ).toEqual([]);
    });

    it("a chosen space must be one the caller sees: an unseen one is a 404 before any other refusal", async () => {
      const hidden = await seedUnreachableSpace(ctx.orgId);
      const seen = await orgSpaceIds(ctx.orgId);
      seen.delete(hidden);
      seen.delete(spaceC.spaceId);
      const create = (spaceIds: string[]) =>
        createIntegrationOAuthClient(
          spaceA,
          INTEGRATION,
          AUTH_KEY,
          { clientId: `c-${spaceIds.join()}`, clientSecret: "s" },
          {
            governor: FULL,
            seen,
            access: { allPersonalSpaces: false, allTeamSpaces: false, spaceIds },
          },
        );
      // An unseen personal space and an unseen team space alike: never told apart.
      await expect(create([hidden])).rejects.toMatchObject({ status: 404 });
      await expect(create([spaceC.spaceId])).rejects.toMatchObject({ status: 404 });
      await expect(create(["spc_unknown"])).rejects.toMatchObject({ status: 404 });
      // A seen space that may not be chosen still says why.
      await expect(create([spaceA.spaceId])).rejects.toMatchObject({ status: 400 });
      expect(await db.select().from(integrationOauthClients)).toHaveLength(0);
      // Without a listing of the spaces it sees, a caller (the platform's DCR) chooses none.
      await expect(
        createIntegrationOAuthClient(
          spaceA,
          INTEGRATION,
          AUTH_KEY,
          { clientId: "platform", clientSecret: "s" },
          {
            governor: FULL,
            access: { allPersonalSpaces: false, allTeamSpaces: false, spaceIds: [spaceB.spaceId] },
          },
        ),
      ).rejects.toMatchObject({ status: 404 });

      // An unseen chosen space already there is kept; adding one is a 404.
      const client = await seedClient({ clientId: "kept", access: { spaceIds: [spaceC.spaceId] } });
      const kept = await setIntegrationOAuthClientAccess(
        ctx.orgId,
        INTEGRATION,
        client,
        { allPersonalSpaces: false, allTeamSpaces: false, spaceIds: [spaceB.spaceId] },
        FULL,
        seen,
      );
      expect(kept.client.access.spaceIds).toEqual([spaceB.spaceId, spaceC.spaceId].sort());
      await expect(
        setIntegrationOAuthClientAccess(
          ctx.orgId,
          INTEGRATION,
          client,
          { allPersonalSpaces: false, allTeamSpaces: false, spaceIds: [hidden] },
          FULL,
          seen,
        ),
      ).rejects.toMatchObject({ status: 404 });
    });
  });

  describe("update / delete by id", () => {
    const input = { clientSecret: "new", redirectUri: "https://example.com/cb" };

    it("update finds a client by id whatever it reaches (404 for another integration or org)", async () => {
      const orgRow = await seedOrgClient("org-client");
      const homeB = await seedClient({
        clientId: "space-b",
        access: { spaceIds: [spaceB.spaceId] },
      });
      const foreign = await seedOrgClient("foreign", false, other.orgId);
      for (const [orgId, id, pkg] of [
        [ctx.orgId, orgRow, REMOTE],
        [ctx.orgId, homeB, REMOTE],
        [ctx.orgId, foreign, INTEGRATION],
        [other.orgId, orgRow, INTEGRATION],
      ] as const) {
        await expect(
          updateIntegrationOAuthClient(orgId, pkg, id, input, FULL, await orgSpaceIds(orgId)),
        ).rejects.toMatchObject({ status: 404 });
      }
      for (const id of [orgRow, homeB]) {
        const { previous, client } = await updateIntegrationOAuthClient(
          ctx.orgId,
          INTEGRATION,
          id,
          input,
          FULL,
          await orgSpaceIds(ctx.orgId),
        );
        expect(previous.redirect_uri).toBeNull();
        expect(client).toMatchObject({ id, redirect_uri: "https://example.com/cb" });
      }
    });

    it("update is governed by the client: its integration home's governors, or the org for an org axis", async () => {
      const orgRow = await seedOrgClient("org-client");
      const homeA = await seedClient({ clientId: "space-a" });
      await expect(
        updateIntegrationOAuthClient(
          ctx.orgId,
          INTEGRATION,
          orgRow,
          input,
          governing(spaceA.spaceId),
          await orgSpaceIds(ctx.orgId),
        ),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        updateIntegrationOAuthClient(
          ctx.orgId,
          INTEGRATION,
          homeA,
          input,
          governing(spaceB.spaceId),
          await orgSpaceIds(ctx.orgId),
        ),
      ).rejects.toMatchObject({ status: 403 });
      await updateIntegrationOAuthClient(
        ctx.orgId,
        INTEGRATION,
        homeA,
        input,
        governing(spaceA.spaceId),
        await orgSpaceIds(ctx.orgId),
      );
    });

    it("update refuses an auto-provisioned client and an adoption", async () => {
      seedSystemClient();
      const auto = await seedClient({
        clientId: "dcr",
        access: WHOLE_ORG_ACCESS,
        autoProvisioned: true,
      });
      const adopted = await seedAdoption({});
      for (const id of [auto, adopted]) {
        await expect(
          updateIntegrationOAuthClient(
            ctx.orgId,
            INTEGRATION,
            id,
            input,
            FULL,
            await orgSpaceIds(ctx.orgId),
          ),
        ).rejects.toMatchObject({ status: 400 });
      }
    });

    it("delete finds a client by id whatever it reaches (404 for another integration or org)", async () => {
      const orgRow = await seedOrgClient("org-client");
      const homeB = await seedClient({
        clientId: "space-b",
        access: { spaceIds: [spaceB.spaceId] },
      });
      for (const [orgId, id, pkg] of [
        [ctx.orgId, orgRow, REMOTE],
        [other.orgId, homeB, INTEGRATION],
      ] as const) {
        await expect(
          deleteIntegrationOAuthClient(orgId, pkg, id, FULL, await orgSpaceIds(orgId)),
        ).rejects.toMatchObject({
          status: 404,
        });
      }
      expect(
        await deleteIntegrationOAuthClient(
          ctx.orgId,
          INTEGRATION,
          homeB,
          FULL,
          await orgSpaceIds(ctx.orgId),
        ),
      ).toMatchObject({
        client: { id: homeB, client_id: "space-b" },
        deletedConnections: 0,
        disabledScheduleIds: [],
      });
    });

    it("delete is governed by the client; a machine client is deleted by the organization only", async () => {
      const orgRow = await seedOrgClient("org-client");
      const homeA = await seedClient({ clientId: "space-a" });
      const auto = await seedClient({
        clientId: "dcr",
        access: WHOLE_ORG_ACCESS,
        autoProvisioned: true,
      });
      const homeAdmin = governing(spaceA.spaceId);
      for (const id of [orgRow, auto]) {
        await expect(
          deleteIntegrationOAuthClient(
            ctx.orgId,
            INTEGRATION,
            id,
            homeAdmin,
            await orgSpaceIds(ctx.orgId),
          ),
        ).rejects.toMatchObject({ status: 403 });
      }
      await expect(
        deleteIntegrationOAuthClient(
          ctx.orgId,
          INTEGRATION,
          homeA,
          governing(spaceB.spaceId),
          await orgSpaceIds(ctx.orgId),
        ),
      ).rejects.toMatchObject({ status: 403 });
      await deleteIntegrationOAuthClient(
        ctx.orgId,
        INTEGRATION,
        homeA,
        homeAdmin,
        await orgSpaceIds(ctx.orgId),
      );
      await deleteIntegrationOAuthClient(
        ctx.orgId,
        INTEGRATION,
        auto,
        FULL,
        await orgSpaceIds(ctx.orgId),
      );
    });

    it("delete cascades the org's connections the client minted in every space, not another org's", async () => {
      const orgRow = await seedOrgClient("org-client", true);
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
      expect(
        await deleteIntegrationOAuthClient(
          ctx.orgId,
          INTEGRATION,
          orgRow,
          FULL,
          await orgSpaceIds(ctx.orgId),
        ),
      ).toMatchObject({ deletedConnections: 2, disabledScheduleIds: [] });
      const left = await db
        .select({ orgId: integrationConnections.orgId })
        .from(integrationConnections)
        .where(eq(integrationConnections.clientRef, orgRow));
      expect(left).toEqual([{ orgId: other.orgId }]);
    });
  });

  describe("delete and the defaults", () => {
    const del = async (id: string) =>
      deleteIntegrationOAuthClient(ctx.orgId, INTEGRATION, id, FULL, await orgSpaceIds(ctx.orgId));

    it("refuses deleting the org default while another client reaches every space", async () => {
      const orgDefault = await seedOrgClient("org-d", true);
      const other = await seedOrgClient("org-o");
      await expect(del(orgDefault)).rejects.toMatchObject({
        status: 409,
        code: "default_client_in_use",
      });
      expect(await db.select().from(integrationOauthClients)).toHaveLength(2);
      // Once another one is the default, the former can go; then the last one too.
      await setOrgDefaultIntegrationClient(org, INTEGRATION, AUTH_KEY, other, new Set<string>());
      await del(orgDefault);
      await del(other);
      expect(await db.select().from(integrationOauthClients)).toHaveLength(0);
    });

    it("deleting the last org default is allowed: the org has no default", async () => {
      const only = await seedOrgClient("org-d", true);
      await del(only);
      expect(
        (await listIntegrationClients(spaceA, INTEGRATION, AUTH_KEY, FULL, new Set<string>()))
          .default,
      ).toBeNull();
    });

    it("the org default is deletable beside a narrower client or a machine client", async () => {
      const orgDefault = await seedOrgClient("org-d", true);
      await seedClient({ clientId: "dcr", access: WHOLE_ORG_ACCESS, autoProvisioned: true });
      await seedClient({ clientId: "teams", access: { allTeamSpaces: true } });
      await del(orgDefault);
    });

    it("deleting a non-default client, the spaces that chose it inherit again", async () => {
      const orgDefault = await seedOrgClient("org-d", true);
      const chosen = await seedOrgClient("org-o");
      await chooseFor(spaceA, chosen);
      await del(chosen);
      expect(await choiceOf(spaceA)).toBeUndefined();
      expect(
        (await listIntegrationClients(spaceA, INTEGRATION, AUTH_KEY, FULL, new Set<string>()))
          .default,
      ).toEqual({
        client_ref: orgDefault,
        inherited: true,
      });
    });

    it("deleting the client a space chose returns that space to inheriting", async () => {
      const orgDefault = await seedOrgClient("org-d", true);
      const own = await seedClient({ clientId: "space-a", isDefault: true });
      expect(await choiceOf(spaceA)).toBe(own);
      await del(own);
      expect(await choiceOf(spaceA)).toBeUndefined();
      expect(await connectClientId(spaceA)).toBe("org-d");
      expect(
        (await listIntegrationClients(spaceA, INTEGRATION, AUTH_KEY, FULL, new Set<string>()))
          .default,
      ).toEqual({
        client_ref: orgDefault,
        inherited: true,
      });
    });

    it("deleting a space's chosen client beside another with no org default: the space resolves to the one left", async () => {
      const chosen = await seedClient({ clientId: "a-1", isDefault: true });
      const other = await seedClient({ clientId: "a-2" });
      await del(chosen);
      expect(await choiceOf(spaceA)).toBeUndefined();
      expect(await defaultIn(spaceA)).toEqual({ client_ref: other, inherited: true });
    });

    it("deleting a space's chosen client when it is the space's last usable one: the space has nothing to choose", async () => {
      seedSystemClient();
      const chosen = await seedClient({ clientId: "a-1", isDefault: true });
      // An adoption whose platform client the deployment dropped is not usable.
      await seedAdoption({ ref: SYSTEM_ID_2 });
      await del(chosen);
      expect(await choiceOf(spaceA)).toBeUndefined();
    });

    it("a space drops its choice at any time; with several clients reaching it and no org default, a connect is a 409", async () => {
      const own = await seedClient({ clientId: "a-1", isDefault: true });
      await setSpaceDefaultIntegrationClient(spaceA, INTEGRATION, AUTH_KEY, null);
      expect(await choiceOf(spaceA)).toBeUndefined();
      expect(await defaultIn(spaceA)).toEqual({ client_ref: own, inherited: true });
      await seedClient({ clientId: "a-2" });
      expect(await defaultIn(spaceA)).toBeNull();
      await expect(connectClientId(spaceA)).rejects.toMatchObject({
        status: 409,
        code: "oauth_client_default_missing",
      });
    });

    it("deleting the last org default writes no choice: a space keeps its own, another reached by several clients has no default", async () => {
      const only = await seedOrgClient("org-d", true);
      await seedClient({ clientId: "a-new" });
      await seedClient({ clientId: "a-old" });
      await seedClient({ clientId: "c-old", access: { spaceIds: [spaceC.spaceId] } });
      const chosenC = await seedClient({
        clientId: "c-new",
        access: { spaceIds: [spaceC.spaceId] },
      });
      await chooseFor(spaceC, chosenC);
      await seedClient({ clientId: "b-1", access: { spaceIds: [spaceB.spaceId] } });
      await del(only);
      expect(await choiceOf(spaceA)).toBeUndefined();
      expect(await defaultIn(spaceA)).toBeNull();
      expect(await defaultIn(spaceC)).toEqual({ client_ref: chosenC, inherited: false });
      expect(await placementOf(spaceB)).toBeUndefined();
    });

    it("deleting a client that leaves the org a default writes no space choice", async () => {
      const orgDefault = await seedOrgClient("org-d", true);
      const other = await seedOrgClient("org-o");
      await seedClient({ clientId: "a-1" });
      await del(other);
      expect(await choiceOf(spaceA)).toBeUndefined();
      expect(
        (await listIntegrationClients(spaceA, INTEGRATION, AUTH_KEY, FULL, new Set<string>()))
          .default,
      ).toEqual({
        client_ref: orgDefault,
        inherited: true,
      });
    });
  });

  describe("the space's choice lives on its placement row", () => {
    it("choosing where the integration is placed without a row creates it, switched as by default", async () => {
      const orgClient = await seedOrgClient("org-d", true);
      // Homed in space A, no row there: an integration is off without one.
      expect(await placementOf(spaceA)).toBeUndefined();
      await setSpaceDefaultIntegrationClient(spaceA, INTEGRATION, AUTH_KEY, orgClient);
      expect(await placementOf(spaceA)).toMatchObject({
        enabled: false,
        placedByOffer: false,
        oauthClientDefaults: { [AUTH_KEY]: orgClient },
      });
    });

    it("choosing in a space an offer reaches creates the row enabled", async () => {
      const orgClient = await seedOrgClient("org-d", true);
      await db.delete(orgPackageOffers).where(eq(orgPackageOffers.packageId, INTEGRATION));
      await db.delete(spacePackages).where(eq(spacePackages.packageId, INTEGRATION));
      await seedOrgOffer(ctx.orgId, INTEGRATION);
      expect(await placementOf(spaceC)).toBeUndefined();
      await setSpaceDefaultIntegrationClient(spaceC, INTEGRATION, AUTH_KEY, orgClient);
      expect(await placementOf(spaceC)).toMatchObject({
        enabled: true,
        placedByOffer: true,
        oauthClientDefaults: { [AUTH_KEY]: orgClient },
      });
    });

    it("an existing row keeps its state; choosing where the integration is not placed is a 404", async () => {
      const orgClient = await seedOrgClient("org-d", true);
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

    it("a new choice replaces the stored one", async () => {
      await chooseFor(spaceA, crypto.randomUUID());
      const next = crypto.randomUUID();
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

    it("creating a client from a space where the integration is not placed is a 404 and leaves no client", async () => {
      await expect(
        createIntegrationOAuthClient(
          spaceB,
          INTEGRATION,
          AUTH_KEY,
          {
            clientId: "space-b",
            clientSecret: "secret",
          },
          { governor: FULL },
        ),
      ).rejects.toMatchObject({ status: 404 });
      expect(await db.select().from(integrationOauthClients)).toEqual([]);
      expect(await placementOf(spaceB)).toBeUndefined();
    });

    it("inheriting removes the auth's entry only", async () => {
      const orgClient = await seedOrgClient("org-d", true);
      const otherAuthClient = crypto.randomUUID();
      await chooseFor(spaceA, orgClient);
      await seedSpaceClientChoice(spaceA.spaceId, INTEGRATION, "key", otherAuthClient);
      await setSpaceDefaultIntegrationClient(spaceA, INTEGRATION, AUTH_KEY, null);
      expect((await placementOf(spaceA))!.oauthClientDefaults).toEqual({ key: otherAuthClient });
    });

    it("deleting a client clears its entry in every space that chose it, and nothing else", async () => {
      await seedOrgClient("org-d", true);
      const chosen = await seedOrgClient("org-o");
      const kept = await seedOrgClient("org-k");
      const otherAuthClient = crypto.randomUUID();
      await chooseFor(spaceA, chosen);
      await chooseFor(spaceB, chosen);
      await seedSpaceClientChoice(spaceA.spaceId, INTEGRATION, "key", otherAuthClient);
      await chooseFor(spaceC, kept);
      await deleteIntegrationOAuthClient(
        ctx.orgId,
        INTEGRATION,
        chosen,
        FULL,
        await orgSpaceIds(ctx.orgId),
      );
      expect((await placementOf(spaceA))!.oauthClientDefaults).toEqual({ key: otherAuthClient });
      expect((await placementOf(spaceB))!.oauthClientDefaults).toEqual({});
      expect(await choiceOf(spaceC)).toBe(kept);
      const listed = await listIntegrationClients(
        org,
        INTEGRATION,
        AUTH_KEY,
        FULL,
        new Set([spaceA.spaceId, spaceB.spaceId, spaceC.spaceId]),
      );
      expect(listed.clients.find((c) => c.client_ref === kept)!.default_in_space_ids).toEqual([
        spaceC.spaceId,
      ]);
    });

    it("deleting a client clears its choice in a chosen space that chose it", async () => {
      const own = await seedClient({ clientId: "space-b", access: { spaceIds: [spaceB.spaceId] } });
      await chooseFor(spaceB, own);
      expect(await choiceOf(spaceB)).toBe(own);
      await deleteIntegrationOAuthClient(
        ctx.orgId,
        INTEGRATION,
        own,
        FULL,
        await orgSpaceIds(ctx.orgId),
      );
      expect((await placementOf(spaceB))!.oauthClientDefaults).toEqual({});
    });

    it("withdrawing the placement drops the choice", async () => {
      const orgClient = await seedOrgClient("org-d", true);
      await seedSpacePackage(spaceB.spaceId, INTEGRATION, { enabled: true });
      await setSpaceDefaultIntegrationClient(spaceB, INTEGRATION, AUTH_KEY, orgClient);
      expect(await choiceOf(spaceB)).toBe(orgClient);
      await db.transaction((tx) =>
        withdrawPlacement(tx, spaceB.orgId, INTEGRATION, [spaceB.spaceId]),
      );
      expect(await choiceOf(spaceB)).toBeUndefined();
      expect(
        (await listIntegrationClients(spaceB, INTEGRATION, AUTH_KEY, FULL, new Set<string>()))
          .default,
      ).toEqual({
        client_ref: orgClient,
        inherited: true,
      });
    });
  });

  describe("connection_count", () => {
    it("counts the org's connections each client minted, whichever space lists it, and the delete removes that many", async () => {
      const orgRow = await seedOrgClient("org-client", true);
      const spaceRow = await seedClient({ clientId: "space-a" });
      const endUser = await seedEndUser({ orgId: ctx.orgId, spaceId: spaceB.spaceId });
      // Org client: one org-scoped row, one space-B row, and another org's row it never counts.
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
      // Home-only client: two org-scoped rows made in space A.
      for (const label of ["Connexion 2", "Connexion 3"]) {
        await seedConnection({
          spaceId: null,
          originSpaceId: spaceA.spaceId,
          userId: ctx.user.id,
          clientRef: spaceRow,
          label,
        });
      }

      const countsOf = async (owner: SpaceScope | OrgScope) =>
        Object.fromEntries(
          (
            await listIntegrationClients(owner, INTEGRATION, AUTH_KEY, FULL, new Set<string>())
          ).clients.map((c) => [c.client_ref, c.connection_count]),
        );
      // The count is the organization's, not the listing space's.
      expect(await countsOf(spaceA)).toEqual({ [orgRow]: 2, [spaceRow]: 2 });
      expect(await countsOf(spaceB)).toEqual({ [orgRow]: 2 });
      expect(await countsOf(org)).toEqual({ [orgRow]: 2, [spaceRow]: 2 });
      expect(
        await deleteIntegrationOAuthClient(
          ctx.orgId,
          INTEGRATION,
          orgRow,
          FULL,
          await orgSpaceIds(ctx.orgId),
        ),
      ).toMatchObject({ deletedConnections: 2 });
      expect(await countsOf(spaceA)).toEqual({ [spaceRow]: 2 });
      expect(
        await deleteIntegrationOAuthClient(
          ctx.orgId,
          INTEGRATION,
          spaceRow,
          FULL,
          await orgSpaceIds(ctx.orgId),
        ),
      ).toMatchObject({ deletedConnections: 2 });
    });
  });

  describe("the access door: setIntegrationOAuthClientAccess", () => {
    const access = (allPersonalSpaces = false, allTeamSpaces = false, spaceIds: string[] = []) => ({
      allPersonalSpaces,
      allTeamSpaces,
      spaceIds,
    });
    /** Every space the caller sees: the body states the whole chosen set. */
    const seenAll = () =>
      new Set([spaceA.spaceId, spaceB.spaceId, spaceC.spaceId, personal.spaceId]);
    const set = (
      clientId: string,
      next: ReturnType<typeof access>,
      governor = FULL,
      seen: ReadonlySet<string> = seenAll(),
    ) => setIntegrationOAuthClientAccess(ctx.orgId, INTEGRATION, clientId, next, governor, seen);
    beforeEach(async () => {
      for (const scope of [spaceB, spaceC]) await seedSpacePackage(scope.spaceId, INTEGRATION);
    });

    it("narrowing out of a space withdraws the shares of the connections it minted there, disables the schedules naming them there and deletes its choice there, which widening back does not restore", async () => {
      const client = await seedClient({
        clientId: "x",
        access: { spaceIds: [spaceB.spaceId, spaceC.spaceId] },
      });
      await chooseFor(spaceB, client);
      await chooseFor(spaceC, client);
      const member = await memberContext(ctx, "member");
      const connection = await seedConnection({
        spaceId: null,
        originSpaceId: spaceA.spaceId,
        userId: member.user.id,
        clientRef: client,
        sharedSpaceIds: [spaceB.spaceId, spaceC.spaceId],
      });
      // Another connection of another client, shared into B: untouched.
      const bystanderClient = await seedOrgClient("bystander", true);
      const bystander = await seedConnection({
        spaceId: null,
        originSpaceId: spaceA.spaceId,
        userId: member.user.id,
        clientRef: bystanderClient,
        label: "Connexion 2",
        sharedSpaceIds: [spaceB.spaceId],
      });
      const AGENT = "@myorg/agent-b";
      await seedPackage({
        id: AGENT,
        orgId: ctx.orgId,
        type: "agent",
        homeSpaceId: spaceB.spaceId,
      });
      const schedule = await seedSchedule({
        packageId: AGENT,
        orgId: ctx.orgId,
        spaceId: spaceB.spaceId,
        userId: ctx.user.id,
        connectionOverrides: { [INTEGRATION]: [connection] },
      });

      const result = await set(client, access(false, false, [spaceC.spaceId]));

      expect(result.left).toEqual([spaceB.spaceId]);
      expect(result.disabledScheduleIds).toEqual([schedule.id]);
      expect(result.previous.access.spaceIds).toEqual([spaceB.spaceId, spaceC.spaceId].sort());
      expect(result.client.access.spaceIds).toEqual([spaceC.spaceId]);
      expect(await chosenSpaces(client)).toEqual([spaceC.spaceId]);
      expect(await sharesOf(connection)).toEqual([spaceC.spaceId]);
      expect(await sharesOf(bystander)).toEqual([spaceB.spaceId]);
      expect(await choiceOf(spaceB)).toBeUndefined();
      expect(await choiceOf(spaceC)).toBe(client);
      expect(await defaultIn(spaceB)).toEqual({ client_ref: bystanderClient, inherited: true });
      expect(await defaultIn(spaceC)).toEqual({ client_ref: client, inherited: false });
      const [row] = await db
        .select({ enabled: schedules.enabled, reason: schedules.disabledReason })
        .from(schedules)
        .where(eq(schedules.id, schedule.id));
      expect(row).toEqual({ enabled: false, reason: "connection_out_of_client_reach" });
      await set(client, access(false, false, [spaceB.spaceId, spaceC.spaceId]));
      expect(await defaultIn(spaceB)).toEqual({ client_ref: bystanderClient, inherited: true });
    });

    it("narrowing the personal axis spends as many statements, none binding more, for twelve members as for two, member pins included", async () => {
      const AGENT = "@myorg/agent-p";
      await seedPackage({
        id: AGENT,
        orgId: ctx.orgId,
        type: "agent",
        draftManifest: {
          name: AGENT,
          version: "1.0.0",
          type: "agent",
          schema_version: "0.2",
          dependencies: { integrations: { [INTEGRATION]: "^1.0.0" } },
          integrations_configuration: { [INTEGRATION]: { required: true } },
        },
      });
      const narrowWith = async (members: number) => {
        const client = await seedClient({ clientId: `wide-${members}`, access: WHOLE_ORG_ACCESS });
        const named: string[] = [];
        for (let i = 0; i < members; i++) {
          const spaceId = await seedUnreachableSpace(ctx.orgId, `P${members}-${i}`);
          const [space] = await db
            .select({ ownerUserId: spaces.ownerUserId })
            .from(spaces)
            .where(eq(spaces.id, spaceId));
          const userId = space!.ownerUserId!;
          const connection = await seedConnection({
            spaceId: null,
            originSpaceId: spaceId,
            userId,
            clientRef: client,
          });
          const schedule = await seedSchedule({
            packageId: AGENT,
            orgId: ctx.orgId,
            spaceId,
            userId,
            connectionOverrides: { [INTEGRATION]: [connection] },
          });
          // Named by the member's pin alone: the emptied pin leaves it unnamed.
          const pinned = await seedSchedule({
            packageId: AGENT,
            orgId: ctx.orgId,
            spaceId,
            userId,
            versionOverride: "draft",
          });
          await db.insert(integrationPins).values({
            spaceId,
            packageId: AGENT,
            integrationId: INTEGRATION,
            userId,
            connectionIds: [connection],
          });
          named.push(schedule.id, pinned.id);
        }
        // The one list bound per item is that of the schedules disabled (`disableSchedules`).
        const { count, maxParams, result } = await countStatements(
          () => set(client, access(false, true)),
          /^update "package_schedules" set "enabled"/,
        );
        expect(result.disabledScheduleIds.toSorted()).toEqual(named.toSorted());
        expect(
          await db.select().from(integrationPins).where(eq(integrationPins.packageId, AGENT)),
        ).toEqual([]);
        return { count, maxParams };
      };
      expect(await narrowWith(12)).toEqual(await narrowWith(2));
    });

    it("narrowing out of N spaces with M connections spends as many statements for 8 × 12 as for 3 × 3, none binding the cross product", async () => {
      const AGENT = "@myorg/agent-q";
      await seedPackage({
        id: AGENT,
        orgId: ctx.orgId,
        type: "agent",
        draftManifest: {
          name: AGENT,
          version: "1.0.0",
          type: "agent",
          schema_version: "0.2",
          dependencies: { integrations: { [INTEGRATION]: "^1.0.0" } },
          integrations_configuration: { [INTEGRATION]: { required: true } },
        },
      });
      const narrowWith = async (spaceCount: number, connectionCount: number) => {
        const left: string[] = [];
        for (let i = 0; i < spaceCount; i++) {
          left.push((await seedSpace({ orgId: ctx.orgId, name: `T${spaceCount}-${i}` })).id);
        }
        const client = await seedClient({
          clientId: `narrow-${spaceCount}`,
          access: { spaceIds: left },
        });
        const used = left.at(-1)!;
        const named: string[] = [];
        for (let i = 0; i < connectionCount; i++) {
          const personal = await seedUnreachableSpace(ctx.orgId, `M${spaceCount}-${i}`);
          const [owner] = await db
            .select({ id: spaces.ownerUserId })
            .from(spaces)
            .where(eq(spaces.id, personal));
          // Shared into every space left, used in the last one only: by its owner and a colleague.
          const connection = await seedConnection({
            spaceId: null,
            originSpaceId: spaceA.spaceId,
            userId: owner!.id!,
            clientRef: client,
            sharedSpaceIds: left,
          });
          for (const userId of [owner!.id!, ctx.user.id]) {
            const schedule = await seedSchedule({
              packageId: AGENT,
              orgId: ctx.orgId,
              spaceId: used,
              userId,
              connectionOverrides: { [INTEGRATION]: [connection] },
            });
            named.push(schedule.id);
          }
        }
        const { count, maxParams, result } = await countStatements(() =>
          set(client, access(), FULL, new Set(left)),
        );
        expect(result.disabledScheduleIds.toSorted()).toEqual(named.toSorted());
        const kept = await db
          .select({ spaceId: integrationConnectionShares.spaceId })
          .from(integrationConnectionShares)
          .innerJoin(
            integrationConnections,
            eq(integrationConnections.id, integrationConnectionShares.connectionId),
          )
          .where(eq(integrationConnections.clientRef, client));
        expect(kept).toEqual([]);
        return { count, maxParams };
      };
      const small = await narrowWith(3, 3);
      const large = await narrowWith(8, 12);
      expect(large.count).toBe(small.count);
      // At most a few bind parameters per space and per connection, never one per pair.
      expect(large.maxParams).toBeLessThan(8 * 12);
    });

    it("leaving the team axis keeps exactly the spaces the body names; narrowing the personal axis withdraws", async () => {
      const client = await seedClient({
        clientId: "x",
        access: { allPersonalSpaces: true, allTeamSpaces: true },
      });
      const member = await memberContext(ctx, "member");
      const connection = await seedConnection({
        spaceId: null,
        originSpaceId: spaceA.spaceId,
        userId: member.user.id,
        clientRef: client,
        sharedSpaceIds: [spaceB.spaceId, spaceC.spaceId],
      });
      const result = await set(client, access(false, false, [spaceB.spaceId]));
      // The personal spaces and C left; B is named, so it stays.
      // A personal space is left, never named by id in the home's audit: it is the unnamed side.
      expect(result.unnamedLeft).toContain(personal.spaceId);
      expect(result.left).not.toContain(personal.spaceId);
      expect(result.left).toContain(spaceC.spaceId);
      expect(result.left).not.toContain(spaceB.spaceId);
      expect(result.left).not.toContain(spaceA.spaceId);
      expect(await sharesOf(connection)).toEqual([spaceB.spaceId]);
      expect(await chosenSpaces(client)).toEqual([spaceB.spaceId]);
      expect(result.client.access).toEqual({
        allPersonalSpaces: false,
        allTeamSpaces: false,
        spaceIds: [spaceB.spaceId],
      });
    });

    it("the body replaces axes and chosen spaces together; a chosen space the caller does not see is kept", async () => {
      const client = await seedClient({
        clientId: "x",
        access: { spaceIds: [spaceB.spaceId, spaceC.spaceId] },
      });
      const result = await set(client, access(false, false, []), FULL, new Set([spaceB.spaceId]));
      expect(result.client.access.spaceIds).toEqual([spaceC.spaceId]);
      expect(await chosenSpaces(client)).toEqual([spaceC.spaceId]);
      expect(result.left).toEqual([spaceB.spaceId]);
    });

    it("turning the team axis on clears every chosen space, the ones the caller does not see included", async () => {
      const client = await seedClient({
        clientId: "x",
        access: { spaceIds: [spaceB.spaceId, spaceC.spaceId] },
      });
      const result = await set(client, access(false, true), FULL, new Set([spaceB.spaceId]));
      expect(result.client.access).toEqual({
        allPersonalSpaces: false,
        allTeamSpaces: true,
        spaceIds: [],
      });
      expect(await chosenSpaces(client)).toEqual([]);
      expect(result.left).toEqual([]);
    });

    it("turning the team axis on with no chosen space, then off, leaves no chosen space", async () => {
      const client = await seedClient({ clientId: "x", access: { spaceIds: [spaceB.spaceId] } });
      const on = await set(client, access(false, true));
      expect(on.left).toEqual([]);
      expect(await chosenSpaces(client)).toEqual([]);
      const off = await set(client, access());
      expect(off.left).toEqual(expect.arrayContaining([spaceB.spaceId, spaceC.spaceId]));
      expect(await chosenSpaces(client)).toEqual([]);
    });

    it("refuses (409 connection_pinned) while an org default or admin pin of the space it leaves names a connection it minted", async () => {
      const client = await seedClient({ clientId: "x", access: { spaceIds: [spaceB.spaceId] } });
      const member = await memberContext(ctx, "member");
      const connection = await seedConnection({
        spaceId: null,
        originSpaceId: spaceA.spaceId,
        userId: member.user.id,
        clientRef: client,
        sharedSpaceIds: [spaceB.spaceId],
      });
      await db.insert(integrationOrgDefaults).values({
        spaceId: spaceB.spaceId,
        integrationId: INTEGRATION,
        connectionIds: [connection],
      });
      await expect(set(client, access())).rejects.toMatchObject({
        status: 409,
        code: "connection_pinned",
      });
      expect(await chosenSpaces(client)).toEqual([spaceB.spaceId]);
      expect(await sharesOf(connection)).toEqual([spaceB.spaceId]);
    });

    it("entering a space writes no choice there: the space resolves its default at read time", async () => {
      const client = await seedClient({ clientId: "x" });
      const result = await set(client, access(false, false, [spaceB.spaceId]));
      expect(result.left).toEqual([]);
      expect(await choiceOf(spaceB)).toBeUndefined();
      // The one client reaching B serves it.
      expect(await defaultIn(spaceB)).toEqual({ client_ref: client, inherited: true });
      // An org default reaching B wins over it, still with nothing written.
      const orgDefault = await seedOrgClient("org-d", true);
      expect(await defaultIn(spaceB)).toEqual({ client_ref: orgDefault, inherited: true });
      expect(await choiceOf(spaceB)).toBeUndefined();
    });

    it("reaching every space with no org default makes the client the default; with one, it stays a plain client", async () => {
      const first = await seedClient({ clientId: "x" });
      const wide = access(true, true);
      expect((await set(first, wide)).client.isDefault).toBe(true);
      const second = await seedClient({ clientId: "y" });
      expect((await set(second, wide)).client.isDefault).toBe(false);
    });

    it("the org default narrowed: 409 default_client_in_use while another client reaches every space, otherwise the flag drops", async () => {
      const orgDefault = await seedOrgClient("org-d", true);
      const sibling = await seedOrgClient("org-o");
      await expect(set(orgDefault, access())).rejects.toMatchObject({
        status: 409,
        code: "default_client_in_use",
      });
      const [unchanged] = await db
        .select()
        .from(integrationOauthClients)
        .where(eq(integrationOauthClients.id, orgDefault));
      expect(unchanged).toMatchObject({
        isDefault: true,
        allPersonalSpaces: true,
        allTeamSpaces: true,
      });

      // Partial narrowing of a non-default sibling is fine, and frees the default to narrow.
      await set(sibling, access(false, true));
      const result = await set(orgDefault, access());
      expect(result.client.isDefault).toBe(false);
      expect(
        (await listIntegrationClients(org, INTEGRATION, AUTH_KEY, FULL, new Set<string>()))
          .org_default_ref,
      ).toBeNull();
    });

    it("refuses a machine client, an unknown client, another org's and a malformed space", async () => {
      const auto = await seedClient({
        clientId: "dcr",
        access: WHOLE_ORG_ACCESS,
        autoProvisioned: true,
      });
      await expect(set(auto, access())).rejects.toMatchObject({ status: 400 });
      const client = await seedClient({ clientId: "x" });
      await expect(set(crypto.randomUUID(), access())).rejects.toMatchObject({ status: 404 });
      await expect(
        setIntegrationOAuthClientAccess(
          other.orgId,
          INTEGRATION,
          client,
          access(),
          FULL,
          seenAll(),
        ),
      ).rejects.toMatchObject({ status: 404 });
      await expect(
        setIntegrationOAuthClientAccess(ctx.orgId, REMOTE, client, access(), FULL, seenAll()),
      ).rejects.toMatchObject({ status: 404 });
      // The home and a personal space: a field problem of `space_ids`; a space this organization
      // does not hold: a space that does not exist.
      for (const [bad, status] of [
        [spaceA, 400],
        [personal, 400],
        [{ ...spaceB, spaceId: "spc_missing" }, 404],
        [otherSpace, 404],
      ] as const) {
        await expect(
          set(
            client,
            access(false, false, [bad.spaceId]),
            FULL,
            new Set([...seenAll(), bad.spaceId]),
          ),
        ).rejects.toMatchObject({ status });
      }
      expect(await chosenSpaces(client)).toEqual([]);
    });

    it("governance: an org axis needs the organization; the home's governor alone decides chosen spaces", async () => {
      const homeA = await seedClient({ clientId: "x", access: { spaceIds: [spaceB.spaceId] } });
      const wide = await seedClient({ clientId: "wide", access: { allTeamSpaces: true } });
      const homeAdmin = governing(spaceA.spaceId);
      // Org axis: refused to a space governor, on the way in and on the way out.
      await expect(set(homeA, access(false, true), homeAdmin)).rejects.toMatchObject({
        status: 403,
      });
      await expect(set(wide, access(), homeAdmin)).rejects.toMatchObject({ status: 403 });
      // A team space added needs no permission there: the integration's governor decides.
      const both = access(false, false, [spaceB.spaceId, spaceC.spaceId]);
      expect((await set(homeA, both, homeAdmin)).client.access.spaceIds).toEqual(
        [spaceB.spaceId, spaceC.spaceId].sort(),
      );
      // A governor of a chosen space, not of the home, cannot even withdraw that space.
      await expect(
        set(homeA, access(false, false, [spaceB.spaceId]), governing(spaceC.spaceId)),
      ).rejects.toMatchObject({ status: 403 });
      expect(await chosenSpaces(homeA)).toEqual([spaceB.spaceId, spaceC.spaceId].sort());
      await expect(set(homeA, access(), governing())).rejects.toMatchObject({ status: 403 });
    });

    it("refuses the integration's home and a personal space as a chosen space (400)", async () => {
      const client = await seedClient({ clientId: "x" });
      for (const bad of [spaceA, personal]) {
        await expect(set(client, access(false, false, [bad.spaceId]))).rejects.toMatchObject({
          status: 400,
        });
      }
      await homeIntegrationIn(spaceB);
      await expect(set(client, access(false, false, [spaceB.spaceId]))).rejects.toMatchObject({
        status: 400,
      });
      // Space A is no longer the home: it is an ordinary team space to choose.
      expect((await set(client, access(false, false, [spaceA.spaceId]))).client.access).toEqual(
        access(false, false, [spaceA.spaceId]),
      );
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
          createIntegrationOAuthClient(
            spaceA,
            INTEGRATION,
            AUTH_KEY,
            {
              clientId: "c",
              clientSecret: "s",
            },
            { governor: FULL, access: EVERY_SPACE },
          ),
      }),
      "an org set-default": async () => {
        await seedOrgClient("org-d", true);
        const other = await seedOrgClient("org-o");
        return {
          write: () =>
            setOrgDefaultIntegrationClient(org, INTEGRATION, AUTH_KEY, other, new Set<string>()),
        };
      },
      "a space set-default": async () => {
        const orgClient = await seedOrgClient("org-d", true);
        return {
          write: () => setSpaceDefaultIntegrationClient(spaceA, INTEGRATION, AUTH_KEY, orgClient),
        };
      },
      "an org client's delete": async () => {
        const only = await seedOrgClient("org-d", true);
        const seen = await orgSpaceIds(ctx.orgId);
        return {
          write: () => deleteIntegrationOAuthClient(ctx.orgId, INTEGRATION, only, FULL, seen),
        };
      },
      "a space client's delete": async () => {
        const own = await seedClient({ clientId: "a", isDefault: true });
        const seen = await orgSpaceIds(ctx.orgId);
        return {
          write: () => deleteIntegrationOAuthClient(ctx.orgId, INTEGRATION, own, FULL, seen),
        };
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
          createIntegrationOAuthClient(
            spaceA,
            INTEGRATION,
            AUTH_KEY,
            { clientId, clientSecret: "s" },
            { governor: FULL, access: EVERY_SPACE },
          ),
        ),
      );
      const rows = await db
        .select({ isDefault: integrationOauthClients.isDefault })
        .from(integrationOauthClients);
      expect(rows).toHaveLength(3);
      expect(rows.filter((r) => r.isDefault)).toHaveLength(1);
    });

    it("a space set-default and the delete of the same client never leave a choice naming a deleted client", async () => {
      await seedOrgClient("org-d", true);
      const target = await seedOrgClient("org-o");
      const release = Promise.withResolvers<void>();
      const { pid, holder } = holdTierLock(release.promise);
      const settle = (p: Promise<unknown>) =>
        p.then(
          () => null,
          (err: unknown) => err,
        );
      const deleting = settle(
        deleteIntegrationOAuthClient(
          ctx.orgId,
          INTEGRATION,
          target,
          FULL,
          await orgSpaceIds(ctx.orgId),
        ),
      );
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
    await seedAdoption({ access: WHOLE_ORG_ACCESS, isDefault: true });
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
    await seedOrgClient("org-client", true);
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
