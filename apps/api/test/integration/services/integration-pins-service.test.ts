// SPDX-License-Identifier: Apache-2.0

/**
 * Service-level tests for the DB-querying access/ownership logic in
 * integration-pins-service. The resolver's cascade is unit-tested in
 * integration-connection-resolver with hand-built candidate arrays; this
 * file exercises the real Drizzle queries those candidates come from:
 *
 *   - validatePinTargets — cross-space / cross-integration / sharing /
 *     ownership rejection (the gate every pin write passes through)
 *   - listAccessibleConnections — own ∪ shared into the space, deduped,
 *     scoped to (space, integration), filtered by actor
 *   - renameConnection, shareConnection, unshareConnection — label and share edits, owner vs governor
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { db, truncateAll } from "../../helpers/db.ts";
import { orgSpaceIds, seedShares, testCaller } from "../../helpers/connection-shares.ts";
import {
  createTestContext,
  createTestOrg,
  createTestUser,
  addOrgMember,
  type TestContext,
} from "../../helpers/auth.ts";
import {
  seedEndUser,
  seedOAuthClient,
  seedPackage,
  seedSpacePackage,
  seedSchedule,
  seedSpace,
} from "../../helpers/seed.ts";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  integrationConnectionShares,
  integrationConnections,
  integrationOauthClients,
  spaceIntegrationDefaults,
  integrationPins,
  runs,
  schedules,
  spacePackages,
} from "@appstrate/db/schema";
import type { SpaceScope } from "../../../src/lib/scope.ts";
import type { Permission } from "../../../src/lib/permissions.ts";
import {
  deletePin,
  validatePinTargets,
  listAccessibleConnections,
  listAgentsConsumingIntegration,
  listIntegrationPins,
  upsertIntegrationPin,
  upsertMemberPin,
} from "../../../src/services/integration-pins-service.ts";
import {
  renameConnection,
  shareConnection,
  unshareConnection,
} from "../../../src/services/connection-shares.ts";
import type { ConnectionCaller } from "../../../src/services/connection-reach.ts";
import type { ConnectionPrincipal } from "../../../src/lib/connection-principal.ts";
import { deleteOwnConnection } from "../../../src/services/integration-connections.ts";
import {
  deleteIntegrationOAuthClient,
  SYSTEM_GOVERNOR,
} from "../../../src/services/oauth-clients.ts";
import {
  deleteSpaceDefault,
  getSpaceDefault,
  upsertSpaceDefault,
} from "../../../src/services/space-integration-defaults-service.ts";
import { triggerScheduledRun } from "../../../src/services/scheduler.ts";
import { deleteSpace } from "../../../src/services/spaces.ts";
import { PLATFORM_WRITER } from "../../../src/services/assistant/lock.ts";

const INTEGRATION = "@official/gmail";
const OTHER_INTEGRATION = "@official/clickup";

/**
 * A connection serving `spaceId` — of org scope connected from it when `orgScope`, else scoped to
 * it — shared into it when `shared`, else into `sharedSpaceIds`.
 */
async function seedConnection(opts: {
  integrationId?: string;
  spaceId: string;
  orgScope?: boolean;
  authKey?: string;
  accountId?: string;
  userId?: string | null;
  endUserId?: string | null;
  shared?: boolean;
  sharedSpaceIds?: string[];
  label?: string;
}): Promise<string> {
  const [row] = await db
    .insert(integrationConnections)
    .values({
      integrationId: opts.integrationId ?? INTEGRATION,
      authKey: opts.authKey ?? "google",
      accountId: opts.accountId ?? `acct-${crypto.randomUUID().slice(0, 8)}`,
      orgId: sql`(SELECT org_id FROM spaces WHERE id = ${opts.spaceId})`,
      spaceId: opts.orgScope ? null : opts.spaceId,
      originSpaceId: opts.orgScope ? opts.spaceId : null,
      userId: opts.userId ?? null,
      endUserId: opts.endUserId ?? null,
      credentialsEncrypted: "x",
      scopesGranted: ["openid", "email"],
      label: opts.label ?? `Connexion ${crypto.randomUUID().slice(0, 8)}`,
    })
    .returning({ id: integrationConnections.id });
  await seedShares(row!.id, opts.sharedSpaceIds ?? (opts.shared ? [opts.spaceId] : []));
  return row!.id;
}

/** The spaces the connection is shared into, sorted. */
async function sharesOf(id: string): Promise<string[]> {
  const rows = await db
    .select({ spaceId: integrationConnectionShares.spaceId })
    .from(integrationConnectionShares)
    .where(eq(integrationConnectionShares.connectionId, id));
  return rows.map((row) => row.spaceId).sort();
}

const person = (id: string): ConnectionPrincipal => ({
  kind: "person",
  binding: null,
  actor: { type: "user", id },
});

/** What `userId` can bind in `scope`, as the agent picker lists it. */
const accessible = (scope: SpaceScope, userId: string) =>
  listAccessibleConnections(scope, INTEGRATION, testCaller(person(userId)), null);

const CONNECT: ReadonlySet<Permission> = new Set<Permission>(["integrations:connect"]);
const GOVERN: ReadonlySet<Permission> = new Set<Permission>([
  "integrations:connect",
  "integrations:configure",
]);

describe("integration-pins-service — DB access/ownership", () => {
  let ctx: TestContext;
  let scope: SpaceScope;
  let memberId: string;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "pinsorg" });
    scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    await seedPackage({ id: INTEGRATION, orgId: ctx.orgId, type: "integration", source: "local" });
    await seedPackage({
      id: OTHER_INTEGRATION,
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
    });
    const member = await createTestUser();
    memberId = member.id;
    await addOrgMember(ctx.orgId, member.id);
  });

  const viewer = (id: string, governs = false): ConnectionCaller =>
    testCaller(person(id), {
      spaceId: scope.spaceId,
      governs,
      permissionsIn: async () => CONNECT,
    });

  describe("validatePinTargets", () => {
    /** The refusal with the probed id masked — what a caller could compare across ids. */
    async function refusal(
      ids: string[],
      probed: string,
      opts: Parameters<typeof validatePinTargets>[3],
    ): Promise<{ status: number; code: string; message: string }> {
      try {
        await validatePinTargets(scope, INTEGRATION, ids, opts);
      } catch (err) {
        const e = err as { status: number; code: string; message: string };
        return { status: e.status, code: e.code, message: e.message.replace(probed, "<id>") };
      }
      throw new Error(`validatePinTargets accepted ${ids.join(",")}`);
    }

    // One answer for every id the caller may not pin, so a uuid cannot be probed.
    it("refuses an unknown id, another space, another integration and a private row alike", async () => {
      const otherSpace = await seedSpace({ orgId: ctx.orgId, name: "Other" });
      const inOtherSpace = await seedConnection({
        spaceId: otherSpace.id,
        userId: memberId,
        shared: true,
      });
      const ofOtherIntegration = await seedConnection({
        integrationId: OTHER_INTEGRATION,
        spaceId: scope.spaceId,
        userId: memberId,
        shared: true,
      });
      const privateRow = await seedConnection({
        spaceId: scope.spaceId,
        userId: memberId,
        shared: false,
      });
      const ids = [crypto.randomUUID(), inOtherSpace, ofOtherIntegration, privateRow];

      for (const opts of [{}, { allowOwnedBy: ctx.user.id }]) {
        const answers = await Promise.all(ids.map((id) => refusal([id], id, opts)));
        expect(answers[0]).toMatchObject({ status: 404, code: "not_found" });
        for (const answer of answers) expect(answer).toEqual(answers[0]!);
      }
    });

    it("names the refused id of a set whose other ids are pinnable", async () => {
      const shared = await seedConnection({
        spaceId: scope.spaceId,
        userId: memberId,
        shared: true,
      });
      const unknown = crypto.randomUUID();
      const answer = await refusal([shared, unknown], unknown, {});
      expect(answer.message).toContain("<id>");
      expect(answer).toEqual(await refusal([unknown], unknown, {}));
    });

    it("accepts a set of shared connections under the shared-only default", async () => {
      const ids = [
        await seedConnection({ spaceId: scope.spaceId, userId: memberId, shared: true }),
        await seedConnection({ spaceId: scope.spaceId, userId: ctx.user.id, shared: true }),
      ];
      await validatePinTargets(scope, INTEGRATION, ids, {});
    });

    it("refuses the caller's own private row under the shared-only default, with the same answer", async () => {
      const own = await seedConnection({ spaceId: scope.spaceId, userId: ctx.user.id });
      const unknown = crypto.randomUUID();
      expect(await refusal([own], own, {})).toEqual(await refusal([unknown], unknown, {}));
    });

    it("accepts allowOwnedBy for the caller's own row beside a shared one", async () => {
      const ids = [
        await seedConnection({ spaceId: scope.spaceId, userId: ctx.user.id }),
        await seedConnection({ spaceId: scope.spaceId, userId: memberId, shared: true }),
      ];
      await validatePinTargets(scope, INTEGRATION, ids, { allowOwnedBy: ctx.user.id });
    });
  });

  describe("listAccessibleConnections", () => {
    it("returns the actor's own connections plus org-shared, deduped", async () => {
      const own = await seedConnection({ spaceId: scope.spaceId, userId: ctx.user.id });
      const sharedByMember = await seedConnection({
        spaceId: scope.spaceId,
        userId: memberId,
        shared: true,
      });
      // Owned AND shared by the caller — must appear exactly once.
      const ownAndShared = await seedConnection({
        spaceId: scope.spaceId,
        userId: ctx.user.id,
        shared: true,
      });
      // Another member's private connection — must NOT be visible.
      await seedConnection({ spaceId: scope.spaceId, userId: memberId });

      const list = await accessible(scope, ctx.user.id);
      const ids = list.map((c) => c.id);
      expect(ids).toContain(own);
      expect(ids).toContain(sharedByMember);
      expect(ids).toContain(ownAndShared);
      expect(ids.filter((i) => i === ownAndShared)).toHaveLength(1);
      expect(list).toHaveLength(3);
    });

    it("excludes connections from other integrations and other spaces", async () => {
      const visible = await seedConnection({
        spaceId: scope.spaceId,
        userId: ctx.user.id,
      });
      await seedConnection({
        integrationId: OTHER_INTEGRATION,
        spaceId: scope.spaceId,
        userId: ctx.user.id,
      });
      const otherSpace = await seedSpace({ orgId: ctx.orgId, name: "Other" });
      await seedConnection({
        spaceId: otherSpace.id,
        userId: ctx.user.id,
        shared: true,
      });

      const list = await accessible(scope, ctx.user.id);
      expect(list.map((c) => c.id)).toEqual([visible]);
    });
  });

  // ─── the ONE activation rule, on the two readers that used to take a
  //     `space_packages` row as the answer ────────────────────────────────
  describe("activation — a row is not the answer", () => {
    function agentManifest(id: string): Record<string, unknown> {
      return {
        name: id,
        version: "1.0.0",
        type: "agent",
        schema_version: "0.2",
        display_name: `Agent ${id}`,
        dependencies: { integrations: { [INTEGRATION]: "^1.0.0" } },
      };
    }

    /** An agent declaring INTEGRATION, homed where told, with a row HERE. */
    async function seedConsumingAgent(
      id: string,
      opts: { homeSpaceId: string; enabled?: boolean },
    ): Promise<void> {
      await seedPackage({
        id,
        orgId: ctx.orgId,
        type: "agent",
        homeSpaceId: opts.homeSpaceId,
        draftManifest: agentManifest(id),
      });
      await seedSpacePackage(scope.spaceId, id, { enabled: opts.enabled ?? true });
    }

    it("listAgentsConsumingIntegration lists only the agents this space RUNS", async () => {
      const elsewhere = await seedSpace({ orgId: ctx.orgId, name: "Elsewhere" });
      await seedConsumingAgent("@pinsorg/runs-here", { homeSpaceId: scope.spaceId });
      // Switched OFF: the row is the space's decision, and it says no.
      await seedConsumingAgent("@pinsorg/switched-off", {
        homeSpaceId: scope.spaceId,
        enabled: false,
      });
      // Placed here from another home and switched on: it runs here too.
      await seedConsumingAgent("@pinsorg/placed-here", { homeSpaceId: elsewhere.id });
      // Placed and switched on in ANOTHER space only: it runs nowhere here.
      await seedPackage({
        id: "@pinsorg/elsewhere",
        orgId: ctx.orgId,
        type: "agent",
        homeSpaceId: elsewhere.id,
        draftManifest: agentManifest("@pinsorg/elsewhere"),
      });
      await seedSpacePackage(elsewhere.id, "@pinsorg/elsewhere");

      const listed = await listAgentsConsumingIntegration(scope, INTEGRATION);
      expect(listed.map((a) => a.agent_package_id)).toEqual([
        "@pinsorg/placed-here",
        "@pinsorg/runs-here",
      ]);
    });

    it("a pin is refused for an agent this space does not RUN", async () => {
      const connectionId = await seedConnection({
        spaceId: scope.spaceId,
        userId: memberId,
        shared: true,
      });
      await seedConsumingAgent("@pinsorg/pin-off", {
        homeSpaceId: scope.spaceId,
        enabled: false,
      });

      await expect(
        upsertIntegrationPin(PLATFORM_WRITER, scope, INTEGRATION, {
          agentPackageId: "@pinsorg/pin-off",
          connectionIds: [connectionId],
          allowAdditionalConnections: false,
        }),
      ).rejects.toThrow(/not active in this space/i);

      // Same agent, switched ON — the pin lands.
      await seedSpacePackage(scope.spaceId, "@pinsorg/pin-off", { enabled: true });
      const { pin } = await upsertIntegrationPin(PLATFORM_WRITER, scope, INTEGRATION, {
        agentPackageId: "@pinsorg/pin-off",
        connectionIds: [connectionId],
        allowAdditionalConnections: false,
      });
      expect(pin.connection_ids).toEqual([connectionId]);
    });
  });

  describe("pin sets", () => {
    const AGENT = "@pinsorg/set-agent";

    async function seedSharedConnections(n: number): Promise<string[]> {
      const ids: string[] = [];
      for (let i = 0; i < n; i += 1) {
        ids.push(await seedConnection({ spaceId: scope.spaceId, userId: memberId, shared: true }));
      }
      return ids.sort();
    }

    /** A custom OAuth client of the space, marked as the minter of `connectionIds`; returns its id. */
    async function seedClientMinting(connectionIds: string[]): Promise<string> {
      const [client] = await db
        .insert(integrationOauthClients)
        .values({
          orgId: scope.orgId,
          allTeamSpaces: false,
          integrationId: INTEGRATION,
          authKey: "google",
          clientId: "byo-app",
          clientSecretEncrypted: "x",
        })
        .returning({ id: integrationOauthClients.id });
      await db
        .update(integrationConnections)
        .set({ clientRef: client!.id })
        .where(inArray(integrationConnections.id, connectionIds));
      return client!.id;
    }

    beforeEach(async () => {
      await seedPackage({
        id: AGENT,
        orgId: ctx.orgId,
        type: "agent",
        homeSpaceId: scope.spaceId,
        draftManifest: {
          type: "agent",
          schema_version: "0.1",
          name: AGENT,
          version: "1.0.0",
          display_name: "Set agent",
          prompt: "x",
          dependencies: { integrations: { [INTEGRATION]: "^1.0.0" } },
        },
      });
      await seedSpacePackage(scope.spaceId, AGENT, { enabled: true });
    });

    it("pins N connections as one row, in the caller's order", async () => {
      const ids = await seedSharedConnections(3);
      const { pin } = await upsertIntegrationPin(PLATFORM_WRITER, scope, INTEGRATION, {
        agentPackageId: AGENT,
        connectionIds: ids,
        allowAdditionalConnections: false,
      });
      expect(pin.connection_ids).toEqual(ids);

      const listed = await listIntegrationPins(scope, INTEGRATION);
      expect(listed).toHaveLength(1);
      expect(listed[0]!.connection_ids).toEqual(ids);
    });

    it("says whether each pin's agent is active here; a write answers true", async () => {
      const ids = await seedSharedConnections(1);
      const { pin } = await upsertIntegrationPin(PLATFORM_WRITER, scope, INTEGRATION, {
        agentPackageId: AGENT,
        connectionIds: ids,
        allowAdditionalConnections: false,
      });
      expect(pin.agent_active).toBe(true);
      expect((await listIntegrationPins(scope, INTEGRATION))[0]!.agent_active).toBe(true);

      // Deactivated: the pin stands, its agent runs nowhere here.
      await db
        .update(spacePackages)
        .set({ enabled: false })
        .where(and(eq(spacePackages.spaceId, scope.spaceId), eq(spacePackages.packageId, AGENT)));
      const [listed] = await listIntegrationPins(scope, INTEGRATION);
      expect(listed!.connection_ids).toEqual(ids);
      expect(listed!.agent_active).toBe(false);
    });

    it("a second write REPLACES the set rather than merging into it", async () => {
      const ids = await seedSharedConnections(3);
      const first = await upsertIntegrationPin(PLATFORM_WRITER, scope, INTEGRATION, {
        agentPackageId: AGENT,
        connectionIds: ids,
        allowAdditionalConnections: false,
      });
      expect(first.previous).toBeNull();
      const second = await upsertIntegrationPin(PLATFORM_WRITER, scope, INTEGRATION, {
        agentPackageId: AGENT,
        connectionIds: [ids[2]!],
        allowAdditionalConnections: false,
      });
      expect(second.previous).toEqual({ connectionIds: ids, allowAdditionalConnections: false });
      const listed = await listIntegrationPins(scope, INTEGRATION);
      expect(listed).toHaveLength(1);
      expect(listed[0]!.connection_ids).toEqual([ids[2]!]);
      expect(listed[0]!.connection_ids).not.toContain(ids[0]!);
    });

    it("echoes what the next read returns, in the caller's order", async () => {
      const ids = await seedSharedConnections(2);
      const reversed = [...ids].reverse();
      const { pin } = await upsertIntegrationPin(PLATFORM_WRITER, scope, INTEGRATION, {
        agentPackageId: AGENT,
        connectionIds: reversed.map((id) => id.toUpperCase()),
        allowAdditionalConnections: false,
      });
      expect(pin.connection_ids).toEqual(reversed);
      expect((await listIntegrationPins(scope, INTEGRATION))[0]!.connection_ids).toEqual(
        pin.connection_ids,
      );
    });

    it("deleting a pinned connection leaves its id in the set — the pin never shrinks", async () => {
      const ids = await seedSharedConnections(2);
      await upsertIntegrationPin(PLATFORM_WRITER, scope, INTEGRATION, {
        agentPackageId: AGENT,
        connectionIds: ids,
        allowAdditionalConnections: false,
      });
      await db.delete(integrationConnections).where(eq(integrationConnections.id, ids[1]!));
      expect((await listIntegrationPins(scope, INTEGRATION))[0]!.connection_ids).toEqual(ids);
    });

    it("refuses to unshare ANY member of a pinned set (409 connection_pinned)", async () => {
      const ids = await seedSharedConnections(2);
      await upsertIntegrationPin(PLATFORM_WRITER, scope, INTEGRATION, {
        agentPackageId: AGENT,
        connectionIds: ids,
        allowAdditionalConnections: false,
      });
      await expect(
        unshareConnection({
          connectionId: ids[1]!,
          spaceId: scope.spaceId,
          integrationId: INTEGRATION,
          caller: viewer(memberId),
        }),
      ).rejects.toMatchObject({ status: 409, code: "connection_pinned" });
      // Control: a shared connection outside the set unshares freely.
      const [outside] = await seedSharedConnections(1);
      const { removed } = await unshareConnection({
        connectionId: outside!,
        spaceId: scope.spaceId,
        integrationId: INTEGRATION,
        caller: viewer(memberId),
      });
      expect(removed).toBe(true);
      expect(await sharesOf(outside!)).toEqual([]);
    });

    it("returns the written pin even when the row is deleted right after the write", async () => {
      // An AFTER trigger stands in for a concurrent DELETE landing between the
      // upsert and any follow-up read: the summary must come from the write.
      const ids = await seedSharedConnections(1);
      await db.execute(sql`
        CREATE OR REPLACE FUNCTION pin_vanish_fn() RETURNS trigger AS $$
        BEGIN
          DELETE FROM integration_pins WHERE id = NEW.id;
          RETURN NULL;
        END $$ LANGUAGE plpgsql`);
      await db.execute(sql`
        CREATE TRIGGER pin_vanish_trg AFTER INSERT OR UPDATE ON integration_pins
        FOR EACH ROW EXECUTE FUNCTION pin_vanish_fn()`);
      try {
        const { pin } = await upsertIntegrationPin(PLATFORM_WRITER, scope, INTEGRATION, {
          agentPackageId: AGENT,
          connectionIds: ids,
          allowAdditionalConnections: false,
        });
        expect(pin.connection_ids).toEqual(ids);
        expect(Number.isNaN(Date.parse(pin.createdAt))).toBe(false);
      } finally {
        await db.execute(sql`DROP TRIGGER IF EXISTS pin_vanish_trg ON integration_pins`);
        await db.execute(sql`DROP FUNCTION IF EXISTS pin_vanish_fn()`);
      }
    });

    it("refuses to delete ANY member of a pinned set (409 connection_pinned)", async () => {
      const ids = await seedSharedConnections(2);
      await upsertIntegrationPin(PLATFORM_WRITER, scope, INTEGRATION, {
        agentPackageId: AGENT,
        connectionIds: ids,
        allowAdditionalConnections: false,
      });
      const owner = person(memberId);
      await expect(deleteOwnConnection(owner, ids[1]!)).rejects.toMatchObject({
        status: 409,
        code: "connection_pinned",
      });
      const [still] = await db
        .select({ id: integrationConnections.id })
        .from(integrationConnections)
        .where(eq(integrationConnections.id, ids[1]!));
      expect(still?.id).toBe(ids[1]);
      // Control: a connection outside every set deletes freely.
      const [outside] = await seedSharedConnections(1);
      await deleteOwnConnection(owner, outside!);
    });

    it("a member pin — the owner's own or a colleague's — blocks neither delete nor unshare", async () => {
      const [ownPinned, colleaguePinned, toUnshare] = await seedSharedConnections(3);
      await upsertMemberPin(PLATFORM_WRITER, scope, {
        agentPackageId: AGENT,
        integrationId: INTEGRATION,
        connectionIds: [ownPinned!],
        userId: memberId,
      });
      for (const id of [colleaguePinned!, toUnshare!]) {
        await upsertMemberPin(PLATFORM_WRITER, scope, {
          agentPackageId: AGENT,
          integrationId: INTEGRATION,
          connectionIds: [id],
          userId: ctx.user.id,
        });
      }
      const owner = person(memberId);
      await deleteOwnConnection(owner, ownPinned!);
      await deleteOwnConnection(owner, colleaguePinned!);
      const { removed } = await unshareConnection({
        connectionId: toUnshare!,
        spaceId: scope.spaceId,
        integrationId: INTEGRATION,
        caller: viewer(memberId),
      });
      expect(removed).toBe(true);
      expect(await sharesOf(toUnshare!)).toEqual([]);
      const left = await db
        .select({ id: integrationConnections.id })
        .from(integrationConnections)
        .where(inArray(integrationConnections.id, [ownPinned!, colleaguePinned!]));
      expect(left).toEqual([]);
    });

    describe("deleting a connection its owner pinned", () => {
      const OTHER_AGENT = "@pinsorg/other-agent";
      const owner = () => person(memberId);

      async function memberPinSet(userId: string, agent = AGENT): Promise<string[] | null> {
        const [row] = await db
          .select({ connectionIds: integrationPins.connectionIds })
          .from(integrationPins)
          .where(and(eq(integrationPins.userId, userId), eq(integrationPins.packageId, agent)));
        return row?.connectionIds ?? null;
      }

      async function pinAs(userId: string, connectionIds: string[], agent = AGENT) {
        await upsertMemberPin(PLATFORM_WRITER, scope, {
          agentPackageId: agent,
          integrationId: INTEGRATION,
          connectionIds,
          userId,
        });
      }

      beforeEach(async () => {
        await seedPackage({
          id: OTHER_AGENT,
          orgId: ctx.orgId,
          type: "agent",
          homeSpaceId: scope.spaceId,
          draftManifest: {
            type: "agent",
            schema_version: "0.1",
            name: OTHER_AGENT,
            version: "1.0.0",
            display_name: "Other agent",
            prompt: "x",
            dependencies: { integrations: { [INTEGRATION]: "^1.0.0" } },
          },
        });
        await seedSpacePackage(scope.spaceId, OTHER_AGENT, { enabled: true });
      });

      it("leaves the owner's own member pins, keeping the rest of each set in order", async () => {
        const [a, b, c] = await seedSharedConnections(3);
        await pinAs(memberId, [a!, b!, c!]);
        await pinAs(memberId, [b!, a!], OTHER_AGENT);

        await deleteOwnConnection(owner(), b!);

        expect(await memberPinSet(memberId)).toEqual([a!, c!]);
        expect(await memberPinSet(memberId, OTHER_AGENT)).toEqual([a!]);
      });

      it("drops an owner's pin the delete empties, instead of breaking its 1..10 bound", async () => {
        const [a, b] = await seedSharedConnections(2);
        await pinAs(memberId, [a!]);
        await pinAs(memberId, [a!, b!], OTHER_AGENT);

        await deleteOwnConnection(owner(), a!);

        expect(await memberPinSet(memberId)).toBeNull();
        expect(await memberPinSet(memberId, OTHER_AGENT)).toEqual([b!]);
      });

      it("keeps the id in a COLLEAGUE's pin — their set fails loudly, it never shrinks", async () => {
        const [a, b] = await seedSharedConnections(2);
        await pinAs(ctx.user.id, [a!, b!]);

        await deleteOwnConnection(owner(), b!);

        expect(await memberPinSet(ctx.user.id)).toEqual([a!, b!]);
      });

      async function scheduleWith(
        connectionOverrides: Record<string, string[]> | null,
        actor: { userId?: string; endUserId?: string } = { userId: memberId },
      ): Promise<string> {
        const row = await seedSchedule({
          packageId: AGENT,
          orgId: ctx.orgId,
          spaceId: scope.spaceId,
          ...actor,
          connectionOverrides,
        });
        return row.id;
      }

      async function overridesOf(scheduleId: string): Promise<Record<string, string[]> | null> {
        const [row] = await db
          .select({ connectionOverrides: schedules.connectionOverrides })
          .from(schedules)
          .where(eq(schedules.id, scheduleId));
        return row!.connectionOverrides;
      }

      it("prunes the owner's own schedule overrides: a set shrinks, an emptied one drops and disables", async () => {
        const [a, b, c] = await seedSharedConnections(3);
        const shrinks = await scheduleWith({ [INTEGRATION]: [a!, b!] });
        const dropsKey = await scheduleWith({ [INTEGRATION]: [b!], [OTHER_INTEGRATION]: [c!] });
        const nulls = await scheduleWith({ [INTEGRATION]: [b!] });
        const untouched = await scheduleWith({ [INTEGRATION]: [a!] });

        await deleteOwnConnection(owner(), b!);

        expect(await overridesOf(shrinks)).toEqual({ [INTEGRATION]: [a!] });
        expect(await overridesOf(dropsKey)).toEqual({ [OTHER_INTEGRATION]: [c!] });
        expect(await overridesOf(nulls)).toBeNull();
        expect(await overridesOf(untouched)).toEqual({ [INTEGRATION]: [a!] });
        // Only a schedule whose set was EMPTIED stops: it would otherwise fall back unattended.
        const enabled = await db
          .select({ id: schedules.id, enabled: schedules.enabled })
          .from(schedules)
          .where(inArray(schedules.id, [shrinks, dropsKey, nulls, untouched]));
        expect(Object.fromEntries(enabled.map((r) => [r.id, r.enabled]))).toEqual({
          [shrinks]: true,
          [dropsKey]: false,
          [nulls]: false,
          [untouched]: true,
        });
      });

      it("disables a COLLEAGUE's armed schedule naming it, its overrides kept, and its fire runs nothing", async () => {
        const [a, b] = await seedSharedConnections(2);
        const colleague = await seedSchedule({
          packageId: AGENT,
          orgId: ctx.orgId,
          spaceId: scope.spaceId,
          userId: ctx.user.id,
          nextRunAt: new Date(Date.now() + 3_600_000),
          connectionOverrides: { [INTEGRATION]: [a!, b!] },
        });

        const { disabledScheduleIds } = (await deleteOwnConnection(owner(), b!))!;

        expect(disabledScheduleIds).toEqual([colleague.id]);
        const [row] = await db.select().from(schedules).where(eq(schedules.id, colleague.id));
        expect(row).toMatchObject({
          enabled: false,
          disabledReason: "connection_deleted",
          nextRunAt: null,
          connectionOverrides: { [INTEGRATION]: [a!, b!] },
        });
        expect(await triggerScheduledRun(colleague.id)).toBeNull();
        expect(await db.select({ id: runs.id }).from(runs)).toEqual([]);
      });

      it("disables an END USER's armed schedule naming it: its actor has no user id", async () => {
        const [a] = await seedSharedConnections(1);
        const endUser = await seedEndUser({
          orgId: ctx.orgId,
          spaceId: scope.spaceId,
          externalId: "ext-eu-foreign-schedule",
        });
        const foreign = await seedSchedule({
          packageId: AGENT,
          orgId: ctx.orgId,
          spaceId: scope.spaceId,
          endUserId: endUser.id,
          connectionOverrides: { [INTEGRATION]: [a!] },
        });

        const { disabledScheduleIds } = (await deleteOwnConnection(owner(), a!))!;

        expect(disabledScheduleIds).toEqual([foreign.id]);
        const [row] = await db.select().from(schedules).where(eq(schedules.id, foreign.id));
        expect(row).toMatchObject({
          enabled: false,
          disabledReason: "connection_deleted",
          connectionOverrides: { [INTEGRATION]: [a!] },
        });
      });

      it("leaves a colleague's DISABLED schedule naming it as it is, its reason included", async () => {
        const [a] = await seedSharedConnections(1);
        const paused = await seedSchedule({
          packageId: AGENT,
          orgId: ctx.orgId,
          spaceId: scope.spaceId,
          userId: ctx.user.id,
          enabled: false,
          disabledReason: "actor_invalid",
          connectionOverrides: { [INTEGRATION]: [a!] },
        });

        const { disabledScheduleIds } = (await deleteOwnConnection(owner(), a!))!;

        expect(disabledScheduleIds).toEqual([]);
        const [row] = await db.select().from(schedules).where(eq(schedules.id, paused.id));
        expect(row).toEqual(paused);
      });

      it("prunes an end user's own schedules when the end user deletes", async () => {
        const endUser = await seedEndUser({
          orgId: ctx.orgId,
          spaceId: scope.spaceId,
          externalId: "ext-eu-schedule-prune",
        });
        const id = await seedConnection({ spaceId: scope.spaceId, endUserId: endUser.id });
        const own = await scheduleWith({ [INTEGRATION]: [id] }, { endUserId: endUser.id });
        // A member's schedule naming the same id is not the end user's to rewrite.
        const member = await scheduleWith({ [INTEGRATION]: [id] });

        await deleteOwnConnection(
          {
            kind: "delegated",
            actor: { type: "end_user", id: endUser.id },
            binding: { orgId: ctx.orgId, spaceIds: null },
          },
          id,
        );

        expect(await overridesOf(own)).toBeNull();
        expect(await overridesOf(member)).toEqual({ [INTEGRATION]: [id] });
      });

      it("an OAuth client delete forgets its minted connections the same way", async () => {
        const [minted, kept] = await seedSharedConnections(2);
        const clientId = await seedClientMinting([minted!]);
        await pinAs(memberId, [minted!, kept!]);
        await pinAs(memberId, [minted!], OTHER_AGENT);
        const emptied = await scheduleWith({ [INTEGRATION]: [minted!] });

        const { disabledScheduleIds } = await deleteIntegrationOAuthClient(
          scope.orgId,
          INTEGRATION,
          clientId,
          SYSTEM_GOVERNOR,
          await orgSpaceIds(scope.orgId),
        );

        expect(await memberPinSet(memberId)).toEqual([kept!]);
        expect(await memberPinSet(memberId, OTHER_AGENT)).toBeNull();
        expect(await overridesOf(emptied)).toBeNull();
        expect(disabledScheduleIds).toEqual([emptied]);
        const [row] = await db
          .select({ enabled: schedules.enabled })
          .from(schedules)
          .where(eq(schedules.id, emptied));
        expect(row!.enabled).toBe(false);
      });

      it("an OAuth client delete disables a colleague's schedule naming two of its connections once", async () => {
        const minted = await seedSharedConnections(2);
        const clientId = await seedClientMinting(minted);
        const colleague = await seedSchedule({
          packageId: AGENT,
          orgId: ctx.orgId,
          spaceId: scope.spaceId,
          userId: ctx.user.id,
          nextRunAt: new Date(Date.now() + 3_600_000),
          connectionOverrides: { [INTEGRATION]: minted },
        });

        const { disabledScheduleIds } = await deleteIntegrationOAuthClient(
          scope.orgId,
          INTEGRATION,
          clientId,
          SYSTEM_GOVERNOR,
          await orgSpaceIds(scope.orgId),
        );

        expect(disabledScheduleIds).toEqual([colleague.id]);
        const [row] = await db.select().from(schedules).where(eq(schedules.id, colleague.id));
        expect(row).toMatchObject({
          enabled: false,
          disabledReason: "connection_deleted",
          nextRunAt: null,
          connectionOverrides: { [INTEGRATION]: minted },
        });
      });

      it("an OAuth client delete forgets two minted connections sharing a pin and a schedule set", async () => {
        const minted = await seedSharedConnections(2);
        const clientId = await seedClientMinting(minted);
        await pinAs(memberId, minted);
        const emptied = await scheduleWith({ [INTEGRATION]: minted });

        const { deletedConnections, disabledScheduleIds } = await deleteIntegrationOAuthClient(
          scope.orgId,
          INTEGRATION,
          clientId,
          SYSTEM_GOVERNOR,
          await orgSpaceIds(scope.orgId),
        );

        // The pin goes and the schedule is disabled once, whichever connection is forgotten first.
        expect(deletedConnections).toBe(2);
        expect(await memberPinSet(memberId)).toBeNull();
        expect(await overridesOf(emptied)).toBeNull();
        expect(disabledScheduleIds).toEqual([emptied]);
      });

      it("touches no pin and no schedule when the delete is refused", async () => {
        const [a, b] = await seedSharedConnections(2);
        await pinAs(memberId, [a!, b!]);
        const schedule = await scheduleWith({ [INTEGRATION]: [a!, b!] });
        const stranger = person(ctx.user.id);

        expect(await deleteOwnConnection(stranger, b!)).toBeNull();

        expect(await memberPinSet(memberId)).toEqual([a!, b!]);
        expect(await overridesOf(schedule)).toEqual({ [INTEGRATION]: [a!, b!] });
      });
    });

    for (const enforce of [true, false]) {
      it(`an ${enforce ? "ENFORCED" : "SOFT"} org default blocks delete and unshare (409 connection_pinned)`, async () => {
        const [toDelete, toUnshare] = await seedSharedConnections(2);
        await upsertSpaceDefault(scope, INTEGRATION, {
          connectionIds: [toDelete!, toUnshare!],
          enforce,
        });
        const owner = person(memberId);
        await expect(deleteOwnConnection(owner, toDelete!)).rejects.toMatchObject({
          status: 409,
          code: "connection_pinned",
        });
        await expect(
          unshareConnection({
            connectionId: toUnshare!,
            spaceId: scope.spaceId,
            integrationId: INTEGRATION,
            caller: viewer(memberId),
          }),
        ).rejects.toMatchObject({ status: 409, code: "connection_pinned" });
        const left = await db
          .select({ id: integrationConnections.id })
          .from(integrationConnections)
          .where(eq(integrationConnections.id, toDelete!));
        expect(left).toHaveLength(1);
      });
    }

    it("refuses to delete an OAuth client whose minted connection is pinned", async () => {
      const ids = await seedSharedConnections(1);
      const clientId = await seedClientMinting(ids);
      await upsertIntegrationPin(PLATFORM_WRITER, scope, INTEGRATION, {
        agentPackageId: AGENT,
        connectionIds: ids,
        allowAdditionalConnections: false,
      });
      await expect(
        deleteIntegrationOAuthClient(
          scope.orgId,
          INTEGRATION,
          clientId,
          SYSTEM_GOVERNOR,
          await orgSpaceIds(scope.orgId),
        ),
      ).rejects.toMatchObject({ status: 409, code: "connection_pinned" });
      const [kept] = await db
        .select({ id: integrationOauthClients.id })
        .from(integrationOauthClients)
        .where(eq(integrationOauthClients.id, clientId));
      expect(kept?.id).toBe(clientId);
    });

    it("refuses the whole set when ONE member is not shared", async () => {
      const [shared] = await seedSharedConnections(1);
      const personal = await seedConnection({
        spaceId: scope.spaceId,
        userId: memberId,
        shared: false,
      });
      await expect(
        upsertIntegrationPin(PLATFORM_WRITER, scope, INTEGRATION, {
          agentPackageId: AGENT,
          connectionIds: [shared!, personal],
          allowAdditionalConnections: false,
        }),
      ).rejects.toMatchObject({ status: 404, code: "not_found" });
      expect(await listIntegrationPins(scope, INTEGRATION)).toEqual([]);
    });
  });

  describe("additions — an admin pin open to the run's selection (#2043)", () => {
    const AGENT = "@pinsorg/additions-agent";
    const OTHER_AGENT = "@pinsorg/additions-other";

    async function seedAgent(id: string): Promise<void> {
      await seedPackage({
        id,
        orgId: ctx.orgId,
        type: "agent",
        homeSpaceId: scope.spaceId,
        draftManifest: {
          type: "agent",
          schema_version: "0.1",
          name: id,
          version: "1.0.0",
          display_name: id,
          prompt: "x",
          dependencies: { integrations: { [INTEGRATION]: "^1.0.0" } },
        },
      });
      await seedSpacePackage(scope.spaceId, id, { enabled: true });
    }

    const shared = () => seedConnection({ spaceId: scope.spaceId, userId: memberId, shared: true });

    const adminPin = (connectionIds: string[], allowAdditionalConnections: boolean) =>
      upsertIntegrationPin(PLATFORM_WRITER, scope, INTEGRATION, {
        agentPackageId: AGENT,
        connectionIds,
        allowAdditionalConnections,
      });

    /** A member pin row written straight to the table: the controls live outside the pin doors' reach. */
    async function memberPinRow(opts: {
      userId: string;
      spaceId?: string;
      agent?: string;
      integrationId?: string;
    }): Promise<string[]> {
      const connectionIds = [crypto.randomUUID()];
      await db.insert(integrationPins).values({
        spaceId: opts.spaceId ?? scope.spaceId,
        packageId: opts.agent ?? AGENT,
        integrationId: opts.integrationId ?? INTEGRATION,
        userId: opts.userId,
        connectionIds,
      });
      return connectionIds;
    }

    /** Every member pin, as `space|agent|integration|user`, sorted. */
    async function memberPins(): Promise<string[]> {
      const rows = await db
        .select()
        .from(integrationPins)
        .where(sql`${integrationPins.userId} IS NOT NULL`);
      return rows.map((r) => `${r.spaceId}|${r.packageId}|${r.integrationId}|${r.userId}`).sort();
    }

    beforeEach(async () => {
      await seedAgent(AGENT);
      await seedAgent(OTHER_AGENT);
    });

    it("persists the flag, returns it, and lists it; a member pin is never open", async () => {
      const id = await shared();
      const { pin } = await adminPin([id], true);
      expect(pin.allow_additional_connections).toBe(true);
      expect((await listIntegrationPins(scope, INTEGRATION))[0]!.allow_additional_connections).toBe(
        true,
      );

      const member = await upsertMemberPin(PLATFORM_WRITER, scope, {
        agentPackageId: AGENT,
        integrationId: INTEGRATION,
        connectionIds: [id],
        userId: memberId,
      });
      expect(member.pin.allow_additional_connections).toBe(false);

      const closed = await adminPin([id], false);
      expect(closed.previous?.allowAdditionalConnections).toBe(true);
      expect(closed.pin.allow_additional_connections).toBe(false);
      expect((await listIntegrationPins(scope, INTEGRATION))[0]!.allow_additional_connections).toBe(
        false,
      );
    });

    it("the database refuses an open member pin and an open empty floor (CHECK)", async () => {
      const id = await shared();
      const insert = async (userId: string | null, connectionIds: string[]) => {
        await db.insert(integrationPins).values({
          spaceId: scope.spaceId,
          packageId: AGENT,
          integrationId: INTEGRATION,
          userId,
          connectionIds,
          allowAdditionalConnections: true,
        });
      };
      /** The constraint a refused insert names, wherever the driver puts it. */
      const violated = async (write: Promise<void>): Promise<string> => {
        const error = await write.then(
          () => null,
          (err: unknown) => err,
        );
        expect(error).not.toBeNull();
        const cause = (error as { cause?: { message?: string; constraint?: string } }).cause;
        return `${(error as Error).message} ${cause?.message ?? ""} ${cause?.constraint ?? ""}`;
      };
      expect(await violated(insert(memberId, [id]))).toContain(
        "integration_pins_additions_admin_only",
      );
      expect(await violated(insert(null, []))).toContain("integration_pins_additions_need_imposed");
      // Control: the same row is accepted as an admin pin over a non-empty floor.
      await insert(null, [id]);
      expect((await listIntegrationPins(scope, INTEGRATION))[0]!.allow_additional_connections).toBe(
        true,
      );
    });

    /**
     * Every admin pin transition: the pin before (none / open / closed) and the write or delete.
     * A member pin survives only where it was live before AND after (none → open, open → open,
     * open → deleted); every transition into or out of a closed pin purges.
     */
    const transitions: Array<{
      before: "none" | "open" | "closed";
      act: "open" | "closed" | "delete";
      purges: boolean;
    }> = [
      { before: "none", act: "closed", purges: true },
      { before: "none", act: "open", purges: false },
      { before: "open", act: "open", purges: false },
      { before: "open", act: "closed", purges: true },
      { before: "closed", act: "closed", purges: true },
      { before: "closed", act: "open", purges: true },
      { before: "closed", act: "delete", purges: true },
      { before: "open", act: "delete", purges: false },
    ];

    for (const { before, act, purges } of transitions) {
      it(`${before} → ${act === "delete" ? "deleted" : act} ${purges ? "purges" : "keeps"} the member pins of its (space, agent, integration) only`, async () => {
        const id = await shared();
        const colleague = (await createTestUser()).id;
        await addOrgMember(ctx.orgId, colleague);
        const elsewhere = await seedSpace({ orgId: ctx.orgId, name: "Elsewhere" });
        if (before !== "none") await adminPin([id], before === "open");
        const mine = await memberPinRow({ userId: memberId });
        const theirs = await memberPinRow({ userId: colleague });
        await memberPinRow({ userId: memberId, agent: OTHER_AGENT });
        await memberPinRow({ userId: memberId, integrationId: OTHER_INTEGRATION });
        await memberPinRow({ userId: memberId, spaceId: elsewhere.id });
        const controls = [
          `${scope.spaceId}|${OTHER_AGENT}|${INTEGRATION}|${memberId}`,
          `${scope.spaceId}|${AGENT}|${OTHER_INTEGRATION}|${memberId}`,
          `${elsewhere.id}|${AGENT}|${INTEGRATION}|${memberId}`,
        ];
        const triple = [
          `${scope.spaceId}|${AGENT}|${INTEGRATION}|${memberId}`,
          `${scope.spaceId}|${AGENT}|${INTEGRATION}|${colleague}`,
        ];

        const { memberPinsCleared } =
          act === "delete"
            ? await deletePin(PLATFORM_WRITER, scope, AGENT, INTEGRATION, null)
            : await adminPin([id], act === "open");

        expect(await memberPins()).toEqual((purges ? controls : [...controls, ...triple]).sort());
        const cleared = [
          { spaceId: scope.spaceId, userId: memberId, agentPackageId: AGENT, connectionIds: mine },
          {
            spaceId: scope.spaceId,
            userId: colleague,
            agentPackageId: AGENT,
            connectionIds: theirs,
          },
        ].sort((a, b) => a.userId.localeCompare(b.userId));
        expect(memberPinsCleared).toEqual(purges ? cleared : []);
      });
    }

    describe("a member pin is written only where it binds (#2043 B)", () => {
      const memberPin = (connectionIds: string[]) =>
        upsertMemberPin(PLATFORM_WRITER, scope, {
          agentPackageId: AGENT,
          integrationId: INTEGRATION,
          connectionIds,
          userId: memberId,
        });

      /** An enforced default row written straight to the table, past the 409 beside an open pin. */
      async function enforcedDefaultRow(connectionIds: string[]): Promise<void> {
        await db.insert(spaceIntegrationDefaults).values({
          spaceId: scope.spaceId,
          integrationId: INTEGRATION,
          connectionIds,
          enforce: true,
        });
      }

      const governances: Array<{ name: string; impose: (id: string) => Promise<unknown> }> = [
        { name: "a closed admin pin", impose: (id) => adminPin([id], false) },
        { name: "a closed empty admin pin", impose: () => adminPin([], false) },
        {
          name: "an enforced org default",
          impose: (id) =>
            upsertSpaceDefault(scope, INTEGRATION, { connectionIds: [id], enforce: true }),
        },
        {
          name: "an open admin pin under an enforced default",
          impose: async (id) => {
            await adminPin([id], true);
            await enforcedDefaultRow([id]);
          },
        },
      ];

      for (const { name, impose } of governances) {
        it(`under ${name}: 409 connection_additions_blocked, nothing stored, DELETE allowed`, async () => {
          const id = await shared();
          await impose(id);
          // A row of the colleague's, masked: the refusal purges nothing either.
          const colleague = (await createTestUser()).id;
          await addOrgMember(ctx.orgId, colleague);
          await memberPinRow({ userId: colleague });
          const before = await memberPins();

          // Even naming only imposed ids, or `[]`: there it binds nothing.
          for (const set of [[id], [], [id.toUpperCase()]]) {
            await expect(memberPin(set)).rejects.toMatchObject({
              status: 409,
              code: "connection_additions_blocked",
            });
          }
          expect(await memberPins()).toEqual(before);
          await expect(
            deletePin(PLATFORM_WRITER, scope, AGENT, INTEGRATION, memberId),
          ).resolves.toMatchObject({
            previous: null,
          });
        });
      }

      it("under an open admin pin: accepted up to the cap, 409 connection_set_too_large past it", async () => {
        const own = await seedConnection({ spaceId: scope.spaceId, userId: memberId });
        // A floor of 20 straight to the table: the pin door would want each to be a shared row.
        const floor = Array.from({ length: 20 }, () => crypto.randomUUID());
        await db.insert(integrationPins).values({
          spaceId: scope.spaceId,
          packageId: AGENT,
          integrationId: INTEGRATION,
          userId: null,
          connectionIds: floor,
          allowAdditionalConnections: true,
        });
        await expect(memberPin([own])).rejects.toMatchObject({
          status: 409,
          code: "connection_set_too_large",
        });
        expect(await memberPins()).toEqual([]);

        // Nineteen imposed plus one addition is the cap, accepted.
        await db
          .update(integrationPins)
          .set({ connectionIds: floor.slice(1) })
          .where(sql`${integrationPins.userId} IS NULL`);
        expect((await memberPin([own])).pin.connection_ids).toEqual([own]);
      });

      it("ungoverned, or under a soft default: written as before", async () => {
        const id = await shared();
        expect((await memberPin([id])).pin.connection_ids).toEqual([id]);
        await upsertSpaceDefault(scope, INTEGRATION, { connectionIds: [id], enforce: false });
        expect((await memberPin([])).pin.connection_ids).toEqual([]);
      });
    });

    it("deleting an OPEN admin pin purges the member pins strictly narrowing its floor only (#2043 A, H)", async () => {
      const [id, second, addition] = [await shared(), await shared(), await shared()];
      await adminPin([id, second], true);
      const users = await Promise.all(
        Array.from({ length: 5 }, async () => {
          const user = (await createTestUser()).id;
          await addOrgMember(ctx.orgId, user);
          return user;
        }),
      );
      // Narrowing: `[]` and a strict subset. Kept: the whole floor in another order (it binds the
      // same ungoverned), and every set adding a connection.
      const sets = [[], [id.toUpperCase()], [second, id], [id, addition], [addition]];
      for (const [i, connectionIds] of sets.entries()) {
        await db.insert(integrationPins).values({
          spaceId: scope.spaceId,
          packageId: AGENT,
          integrationId: INTEGRATION,
          userId: users[i]!,
          connectionIds,
        });
      }

      const { memberPinsCleared } = await deletePin(
        PLATFORM_WRITER,
        scope,
        AGENT,
        INTEGRATION,
        null,
      );

      expect(memberPinsCleared.map((p) => p.userId).sort()).toEqual([users[0]!, users[1]!].sort());
      expect(await memberPins()).toEqual(
        users
          .slice(2)
          .map((u) => `${scope.spaceId}|${AGENT}|${INTEGRATION}|${u}`)
          .sort(),
      );
    });

    it("deleting an OPEN admin pin under an enforced default purges every member pin of its triple", async () => {
      const [id, addition] = [await shared(), await shared()];
      await adminPin([id], true);
      // Past the 409 beside an open pin (an inactive agent's pin does not refuse it).
      await db.insert(spaceIntegrationDefaults).values({
        spaceId: scope.spaceId,
        integrationId: INTEGRATION,
        connectionIds: [id],
        enforce: true,
      });
      const users = await Promise.all(
        Array.from({ length: 2 }, async () => {
          const user = (await createTestUser()).id;
          await addOrgMember(ctx.orgId, user);
          return user;
        }),
      );
      // One adding a connection, one narrowing: the default masks both once the pin is gone.
      for (const [i, connectionIds] of [[id, addition], []].entries()) {
        await db.insert(integrationPins).values({
          spaceId: scope.spaceId,
          packageId: AGENT,
          integrationId: INTEGRATION,
          userId: users[i]!,
          connectionIds,
        });
      }
      // Control: another agent's member pin of the same integration.
      await memberPinRow({ userId: users[0]!, agent: OTHER_AGENT });

      const { memberPinsCleared } = await deletePin(
        PLATFORM_WRITER,
        scope,
        AGENT,
        INTEGRATION,
        null,
      );

      expect(memberPinsCleared.map((p) => p.userId).sort()).toEqual([...users].sort());
      expect(await memberPins()).toEqual([
        `${scope.spaceId}|${OTHER_AGENT}|${INTEGRATION}|${users[0]!}`,
      ]);
    });

    it("refuses to open under an ENFORCED default (409), and writes nothing", async () => {
      const id = await shared();
      await adminPin([id], false);
      await upsertSpaceDefault(scope, INTEGRATION, { connectionIds: [id], enforce: true });
      // Past the write rule: the refused write must leave even a masked member pin in place.
      await memberPinRow({ userId: memberId });

      await expect(adminPin([id], true)).rejects.toMatchObject({
        status: 409,
        code: "connection_additions_conflict",
      });
      expect((await listIntegrationPins(scope, INTEGRATION))[0]!.allow_additional_connections).toBe(
        false,
      );
      expect(await memberPins()).toHaveLength(1);
      // A closed pin under the same default is accepted.
      expect((await adminPin([id], false)).pin.allow_additional_connections).toBe(false);
    });

    it("opens under a SOFT default", async () => {
      const id = await shared();
      await upsertSpaceDefault(scope, INTEGRATION, { connectionIds: [id], enforce: false });
      expect((await adminPin([id], true)).pin.allow_additional_connections).toBe(true);
    });

    it("two concurrent conflicting writes: exactly one wins, the pair never coexists", async () => {
      // PGlite serialises transactions, so this discriminates only on PostgreSQL (the CI tiers),
      // where it fails without lockIntegrationGovernance (verified).
      const id = await shared();
      for (let round = 0; round < 5; round++) {
        // Fired together, in both orders: the loser must read the winner's committed row.
        const writes =
          round % 2 === 0
            ? [
                adminPin([id], true),
                upsertSpaceDefault(scope, INTEGRATION, { connectionIds: [id], enforce: true }),
              ]
            : [
                upsertSpaceDefault(scope, INTEGRATION, { connectionIds: [id], enforce: true }),
                adminPin([id], true),
              ];
        const settled = await Promise.allSettled(writes);

        expect(settled.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        const refused = settled.find((r) => r.status === "rejected") as PromiseRejectedResult;
        expect(refused.reason).toMatchObject({
          status: 409,
          code: "connection_additions_conflict",
        });
        const pinOpen =
          (await listIntegrationPins(scope, INTEGRATION)).at(0)?.allow_additional_connections ??
          false;
        const enforced = (await getSpaceDefault(scope, INTEGRATION))?.enforce ?? false;
        expect(pinOpen && enforced).toBe(false);
        expect(pinOpen || enforced).toBe(true);

        await db.delete(integrationPins);
        await deleteSpaceDefault(scope, INTEGRATION);
      }
    });

    it("a member pin write racing a write that closes the set never survives it", async () => {
      // As above: PGlite serialises transactions, so this discriminates only on PostgreSQL.
      const [floor, addition] = [await shared(), await shared()];
      const memberPin = () =>
        upsertMemberPin(PLATFORM_WRITER, scope, {
          agentPackageId: AGENT,
          integrationId: INTEGRATION,
          connectionIds: [addition],
          userId: memberId,
        });
      const closers: Array<{
        name: string;
        before: () => Promise<unknown>;
        close: () => Promise<unknown>;
      }> = [
        {
          name: "closing the open admin pin",
          before: () => adminPin([floor], true),
          close: () => adminPin([floor], false),
        },
        {
          name: "enforcing the default",
          before: async () => {
            await db.delete(integrationPins);
            await upsertSpaceDefault(scope, INTEGRATION, {
              connectionIds: [floor],
              enforce: false,
            });
          },
          close: () =>
            upsertSpaceDefault(scope, INTEGRATION, { connectionIds: [floor], enforce: true }),
        },
      ];
      for (const { name, before, close } of closers) {
        for (let round = 0; round < 4; round++) {
          await before();
          // Fired together, in both orders: written first it is purged, second it is refused.
          const settled = await Promise.allSettled(
            round % 2 === 0 ? [memberPin(), close()] : [close(), memberPin()],
          );
          const [memberWrite, closing] = round % 2 === 0 ? settled : [settled[1]!, settled[0]!];

          expect(closing.status, name).toBe("fulfilled");
          if (memberWrite.status === "rejected") {
            expect(memberWrite.reason, name).toMatchObject({
              status: 409,
              code: "connection_additions_blocked",
            });
          }
          expect(await memberPins(), name).toEqual([]);
          await db.delete(integrationPins);
          await deleteSpaceDefault(scope, INTEGRATION);
        }
      }
    });
  });

  describe("renaming — a label is unique per owner (#1622)", () => {
    const rename = (connectionId: string, label: string, by = ctx.user.id) =>
      renameConnection({ connectionId, integrationId: INTEGRATION, caller: viewer(by), label });

    it("refuses a label another of the owner's connections holds (409 connection_label_taken)", async () => {
      await seedConnection({ spaceId: scope.spaceId, userId: ctx.user.id, label: "prod" });
      const mine = await seedConnection({
        spaceId: scope.spaceId,
        userId: ctx.user.id,
        label: "staging",
      });
      await expect(rename(mine, "prod")).rejects.toMatchObject({
        status: 409,
        code: "connection_label_taken",
      });
      const [row] = await db
        .select({ label: integrationConnections.label })
        .from(integrationConnections)
        .where(eq(integrationConnections.id, mine));
      expect(row!.label).toBe("staging");
    });

    it("takes a label a colleague's connection holds: theirs is not disclosed by a refusal", async () => {
      await seedConnection({ spaceId: scope.spaceId, userId: memberId, label: "prod" });
      const mine = await seedConnection({ spaceId: scope.spaceId, userId: ctx.user.id });
      expect((await rename(mine, "prod")).label).toBe("prod");
    });

    it("keeps its own label, and takes one that differs only by case or lives elsewhere", async () => {
      const mine = await seedConnection({
        spaceId: scope.spaceId,
        userId: ctx.user.id,
        label: "prod",
      });
      await seedConnection({
        integrationId: OTHER_INTEGRATION,
        spaceId: scope.spaceId,
        userId: ctx.user.id,
        label: "Prod",
      });
      // Control for the refusal above: the row's own label is not "another" row's.
      expect((await rename(mine, "prod")).label).toBe("prod");
      // Verbatim comparison, the sidecar's enum: `Prod` is a second address.
      await seedConnection({ spaceId: scope.spaceId, userId: ctx.user.id, label: "staging" });
      expect((await rename(mine, "Staging")).label).toBe("Staging");
      // `Prod` is taken on the OTHER integration only.
      expect((await rename(mine, "Prod")).label).toBe("Prod");
    });

    it("a label of one scope does not collide with the owner's row of the other", async () => {
      await seedConnection({ spaceId: scope.spaceId, userId: ctx.user.id, label: "prod" });
      const orgRow = await seedConnection({
        spaceId: scope.spaceId,
        orgScope: true,
        userId: ctx.user.id,
      });
      expect((await rename(orgRow, "prod")).label).toBe("prod");
    });
  });

  describe("org-scope rows — reach of the pickers", () => {
    let other: string;
    beforeEach(async () => {
      other = (await seedSpace({ orgId: ctx.orgId, name: "Other" })).id;
    });

    it("lists the actor's own org row connected elsewhere, and a colleague's only once shared here", async () => {
      const mine = await seedConnection({ spaceId: other, orgScope: true, userId: ctx.user.id });
      const sharedHere = await seedConnection({
        spaceId: other,
        orgScope: true,
        userId: memberId,
        sharedSpaceIds: [other, scope.spaceId],
      });
      await seedConnection({
        spaceId: other,
        orgScope: true,
        userId: memberId,
        sharedSpaceIds: [other],
      });
      const list = await accessible(scope, ctx.user.id);
      expect(list.map((c) => c.id).sort()).toEqual([mine, sharedHere].sort());
      const byId = new Map(list.map((c) => [c.id, c]));
      // The owner sees every target and the origin; a colleague only "shared here".
      expect(byId.get(mine)).toMatchObject({
        scope: "org",
        shared_space_ids: [],
        origin_space_id: other,
      });
      expect(byId.get(sharedHere)).toMatchObject({ scope: "org", shared_here: true });
      expect(byId.get(sharedHere)).not.toHaveProperty("shared_space_ids");
    });

    it("pins an org row shared here, never one shared only elsewhere", async () => {
      const sharedHere = await seedConnection({
        spaceId: other,
        orgScope: true,
        userId: memberId,
        sharedSpaceIds: [scope.spaceId],
      });
      const sharedElsewhere = await seedConnection({
        spaceId: other,
        orgScope: true,
        userId: memberId,
        sharedSpaceIds: [other],
      });
      await validatePinTargets(scope, INTEGRATION, [sharedHere]);
      await expect(validatePinTargets(scope, INTEGRATION, [sharedElsewhere])).rejects.toMatchObject(
        { status: 404 },
      );
      // A member pin takes the member's own org row, connected from any space.
      const ownElsewhere = await seedConnection({
        spaceId: other,
        orgScope: true,
        userId: ctx.user.id,
      });
      await validatePinTargets(scope, INTEGRATION, [ownElsewhere], { allowOwnedBy: ctx.user.id });
    });

    it("a member pin refuses the member's own row made elsewhere in a space blocking user connections", async () => {
      await seedSpacePackage(scope.spaceId, INTEGRATION, { blockUserConnections: true });
      const own = await seedConnection({ spaceId: other, orgScope: true, userId: ctx.user.id });
      const ownShared = await seedConnection({
        spaceId: other,
        orgScope: true,
        userId: ctx.user.id,
        sharedSpaceIds: [scope.spaceId],
      });
      const madeHere = await seedConnection({ spaceId: scope.spaceId, userId: ctx.user.id });
      await validatePinTargets(scope, INTEGRATION, [madeHere], { allowOwnedBy: ctx.user.id });
      await expect(
        validatePinTargets(scope, INTEGRATION, [own], { allowOwnedBy: ctx.user.id }),
      ).rejects.toMatchObject({ status: 404 });
      await validatePinTargets(scope, INTEGRATION, [ownShared], { allowOwnedBy: ctx.user.id });
    });
  });

  describe("shares and withdrawals — connection targets", () => {
    let other: string;
    beforeEach(async () => {
      other = (await seedSpace({ orgId: ctx.orgId, name: "Other" })).id;
    });

    /** The owner on the account surface unless a space is named: shares and withdraws. */
    const ownerOn = (spaceId: string | null = null): ConnectionCaller =>
      testCaller(person(memberId), { spaceId, permissionsIn: async () => CONNECT });
    const shareInto = (connectionId: string, spaceId: string, caller = ownerOn()) =>
      shareConnection({ connectionId, spaceId, integrationId: INTEGRATION, caller });
    const withdrawFrom = (connectionId: string, spaceId: string, caller = ownerOn()) =>
      unshareConnection({ connectionId, spaceId, integrationId: INTEGRATION, caller });

    it("the owner shares into several spaces and withdraws one, from any surface", async () => {
      const id = await seedConnection({ spaceId: other, orgScope: true, userId: memberId });
      expect((await shareInto(id, scope.spaceId)).added).toBe(true);
      expect((await shareInto(id, other)).added).toBe(true);
      expect((await shareInto(id, scope.spaceId)).added).toBe(false);
      expect(await sharesOf(id)).toEqual([other, scope.spaceId].sort());
      expect(await withdrawFrom(id, scope.spaceId, ownerOn(scope.spaceId))).toMatchObject({
        removed: true,
        disabledScheduleIds: [],
      });
      expect(await sharesOf(id)).toEqual([other]);
    });

    it("refuses a target outside the org, and a space-scoped row targeting another space (400)", async () => {
      const { defaultSpaceId: foreign } = await createTestOrg(memberId);
      const orgRow = await seedConnection({ spaceId: other, orgScope: true, userId: memberId });
      const spaceRow = await seedConnection({ spaceId: scope.spaceId, userId: memberId });
      for (const [id, target] of [
        [orgRow, foreign],
        [orgRow, "spc_unknown"],
        [spaceRow, other],
      ] as const) {
        await expect(shareInto(id, target)).rejects.toMatchObject({
          status: 400,
          code: "invalid_share_target",
        });
      }
      await shareInto(spaceRow, scope.spaceId);
      expect(await sharesOf(spaceRow)).toEqual([scope.spaceId]);
      expect(await sharesOf(orgRow)).toEqual([]);
    });

    it("refuses sharing an end user's connection (409)", async () => {
      const endUser = await seedEndUser({
        orgId: ctx.orgId,
        spaceId: scope.spaceId,
        externalId: "ext-eu-share",
      });
      const id = await seedConnection({ spaceId: scope.spaceId, endUserId: endUser.id });
      await expect(
        shareInto(id, scope.spaceId, {
          ...viewer(memberId),
          principal: {
            kind: "delegated",
            actor: { type: "end_user", id: endUser.id },
            binding: { orgId: ctx.orgId, spaceIds: null },
          },
        }),
      ).rejects.toMatchObject({ status: 409, code: "end_user_connection_not_shareable" });
    });

    it("a target blocking user connections takes a sharer governing it there (403 otherwise)", async () => {
      await seedSpacePackage(other, INTEGRATION, { blockUserConnections: true });
      const id = await seedConnection({ spaceId: scope.spaceId, orgScope: true, userId: memberId });
      await expect(shareInto(id, other)).rejects.toMatchObject({
        status: 403,
        code: "connection_blocked_by_admin",
      });
      expect(await sharesOf(id)).toEqual([]);

      const asked: string[] = [];
      const governor: ConnectionCaller = {
        ...ownerOn(),
        permissionsIn: async (spaceId) => {
          asked.push(spaceId);
          return spaceId === other ? GOVERN : CONNECT;
        },
      };
      expect((await shareInto(id, other, governor)).added).toBe(true);
      expect(asked).toEqual([other]);
      // Keeping a share there does not: an existing share is answered before any refusal.
      expect((await shareInto(id, other, ownerOn())).added).toBe(false);
    });

    it("a governor withdraws a share its space's own OAuth client hides", async () => {
      const id = await seedConnection({
        spaceId: other,
        orgScope: true,
        userId: memberId,
        sharedSpaceIds: [scope.spaceId],
      });
      await db.insert(integrationOauthClients).values({
        orgId: ctx.orgId,
        allTeamSpaces: false,
        integrationId: INTEGRATION,
        authKey: "google",
        clientId: "byo-app",
        clientSecretEncrypted: "x",
      });
      const { removed } = await withdrawFrom(id, scope.spaceId, viewer(ctx.user.id, true));
      expect(removed).toBe(true);
      expect(await sharesOf(id)).toEqual([]);
    });

    it("accepts a target defaulting to its own OAuth client", async () => {
      await seedOAuthClient({
        orgId: ctx.orgId,
        access: { spaceIds: [other] },
        integrationId: INTEGRATION,
        authKey: "google",
        clientId: "byo-app",
      });
      const madeHere = await seedConnection({
        spaceId: scope.spaceId,
        orgScope: true,
        userId: memberId,
      });
      expect((await shareInto(madeHere, other)).added).toBe(true);
    });

    it("refuses a target deleted after the edit was read, under the lock (400)", async () => {
      const doomed = (await seedSpace({ orgId: ctx.orgId, name: "Doomed" })).id;
      // The edit asks about it before its transaction: the space goes in between.
      const id = await seedConnection({ spaceId: scope.spaceId, orgScope: true, userId: memberId });
      await expect(
        shareInto(id, doomed, {
          ...viewer(memberId),
          spaceId: null,
          permissionsIn: async (spaceId) => {
            await deleteSpace(ctx.orgId, spaceId);
            return GOVERN;
          },
        }),
      ).rejects.toMatchObject({ status: 400, code: "invalid_share_target" });
      expect(await sharesOf(id)).toEqual([]);
    });

    it("a credential bound to a space shares and withdraws that space's share only, and renames only a row of it", async () => {
      const boundPrincipal: ConnectionPrincipal = {
        kind: "delegated",
        actor: { type: "user", id: memberId },
        binding: { orgId: ctx.orgId, spaceIds: [scope.spaceId] },
      };
      // `testCaller` admits the bound space alone, the rule the door's `credentialAdmitsSpace`
      // applies (`connectionCaller`, asserted in `test/unit/lib/connection-principal.test.ts`).
      const bound = testCaller(boundPrincipal, { permissionsIn: async () => CONNECT });
      const orgRow = await seedConnection({
        spaceId: other,
        orgScope: true,
        userId: memberId,
        sharedSpaceIds: [other],
      });
      // An org-level row reaches a credential confined to a space only where its integration runs.
      await seedSpacePackage(scope.spaceId, INTEGRATION);
      // Its shares are read as its own space's: `other` is neither named nor touched.
      expect((await shareInto(orgRow, scope.spaceId, bound)).added).toBe(true);
      await expect(shareInto(orgRow, other, bound)).rejects.toMatchObject({ status: 403 });
      await expect(
        renameConnection({
          connectionId: orgRow,
          integrationId: INTEGRATION,
          caller: bound,
          label: "renamed",
        }),
      ).rejects.toMatchObject({ status: 403 });
      expect(await sharesOf(orgRow)).toEqual([other, scope.spaceId].sort());
      expect(await withdrawFrom(orgRow, scope.spaceId, bound)).toMatchObject({ removed: true });
      expect(await sharesOf(orgRow)).toEqual([other]);

      const spaceRow = await seedConnection({ spaceId: scope.spaceId, userId: memberId });
      const connection = await renameConnection({
        connectionId: spaceRow,
        integrationId: INTEGRATION,
        caller: bound,
        label: "renamed",
      });
      expect(connection.label).toBe("renamed");

      // Deleting: a row of the bound space, never one serving the whole organization.
      await expect(deleteOwnConnection(boundPrincipal, orgRow)).rejects.toMatchObject({
        status: 403,
      });
      await deleteOwnConnection(boundPrincipal, spaceRow);
      const left = await db
        .select({ id: integrationConnections.id })
        .from(integrationConnections)
        .where(inArray(integrationConnections.id, [orgRow, spaceRow]));
      expect(left.map((row) => row.id)).toEqual([orgRow]);
    });

    it("withdrawing is refused only by a pin or default OF that target", async () => {
      const id = await seedConnection({
        spaceId: other,
        orgScope: true,
        userId: memberId,
        sharedSpaceIds: [scope.spaceId, other],
      });
      await upsertSpaceDefault({ orgId: ctx.orgId, spaceId: other }, INTEGRATION, {
        connectionIds: [id],
        enforce: false,
      });
      await expect(withdrawFrom(id, other)).rejects.toMatchObject({
        status: 409,
        code: "connection_pinned",
      });
      expect((await withdrawFrom(id, scope.spaceId)).removed).toBe(true);
    });

    it("disables a colleague's schedule of the withdrawn target only", async () => {
      const AGENT = "@pinsorg/share-agent";
      await seedPackage({ id: AGENT, orgId: ctx.orgId, type: "agent", homeSpaceId: scope.spaceId });
      const id = await seedConnection({
        spaceId: other,
        orgScope: true,
        userId: memberId,
        sharedSpaceIds: [scope.spaceId, other],
      });
      const scheduleIn = (spaceId: string) =>
        seedSchedule({
          packageId: AGENT,
          orgId: ctx.orgId,
          spaceId,
          userId: ctx.user.id,
          connectionOverrides: { [INTEGRATION]: [id] },
        });
      const here = await scheduleIn(scope.spaceId);
      const there = await scheduleIn(other);

      const { disabledScheduleIds } = await withdrawFrom(id, scope.spaceId);

      expect(disabledScheduleIds).toEqual([here.id]);
      const rows = await db
        .select({ id: schedules.id, enabled: schedules.enabled })
        .from(schedules)
        .where(inArray(schedules.id, [here.id, there.id]));
      expect(Object.fromEntries(rows.map((r) => [r.id, r.enabled]))).toEqual({
        [here.id]: false,
        [there.id]: true,
      });
    });

    describe("a governor of this space", () => {
      const governor = (): ConnectionCaller => viewer(ctx.user.id, true);

      it("withdraws this space only, never another space's share", async () => {
        const id = await seedConnection({
          spaceId: other,
          orgScope: true,
          userId: memberId,
          sharedSpaceIds: [scope.spaceId, other],
        });
        await expect(withdrawFrom(id, other, governor())).rejects.toMatchObject({ status: 403 });
        expect(await withdrawFrom(id, scope.spaceId, governor())).toMatchObject({
          removed: true,
        });
        expect(await sharesOf(id)).toEqual([other]);
      });

      it("may not share, nor rename an org row (403), but renames a row of this space", async () => {
        const orgRow = await seedConnection({
          spaceId: other,
          orgScope: true,
          userId: memberId,
          sharedSpaceIds: [scope.spaceId],
        });
        await expect(shareInto(orgRow, scope.spaceId, governor())).rejects.toMatchObject({
          status: 403,
        });
        await expect(
          renameConnection({
            connectionId: orgRow,
            integrationId: INTEGRATION,
            caller: governor(),
            label: "renamed",
          }),
        ).rejects.toMatchObject({ status: 403 });
        const spaceRow = await seedConnection({ spaceId: scope.spaceId, userId: memberId });
        const connection = await renameConnection({
          connectionId: spaceRow,
          integrationId: INTEGRATION,
          caller: governor(),
          label: "renamed",
        });
        expect(connection.label).toBe("renamed");
      });

      it("cannot see a colleague's org row not shared here (404), nor withdraw without governing (403)", async () => {
        const privateRow = await seedConnection({
          spaceId: other,
          orgScope: true,
          userId: memberId,
        });
        await expect(withdrawFrom(privateRow, scope.spaceId, governor())).rejects.toMatchObject({
          status: 404,
        });
        const sharedHere = await seedConnection({
          spaceId: other,
          orgScope: true,
          userId: memberId,
          sharedSpaceIds: [scope.spaceId],
        });
        await expect(
          withdrawFrom(sharedHere, scope.spaceId, viewer(ctx.user.id, false)),
        ).rejects.toMatchObject({ status: 403 });
        // The account surface (no space) is the owner's alone.
        await expect(
          withdrawFrom(sharedHere, scope.spaceId, { ...viewer(ctx.user.id, true), spaceId: null }),
        ).rejects.toMatchObject({ status: 404 });
      });
    });
  });
});
