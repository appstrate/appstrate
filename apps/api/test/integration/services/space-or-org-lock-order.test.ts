// SPDX-License-Identifier: Apache-2.0

/**
 * Lock order against a space or organization change, the one of the `oauth-clients.ts` header:
 * `packages`, the organization row, client rows, governance, space rows, connections. A space
 * deletion takes the first four for the clients homed there, a conversion for the clients it
 * withdraws, then the space row; a connection insert or share locks its minting client before the
 * space. The adoptions a homed client may merge into are among the clients a deletion locks, and
 * its space's placement rows come before the governance, as an armed schedule write takes them.
 * Narrowing a client's access waits on the organization row holding none of the connection or
 * client rows the deletion's cascade locks next; no write in a race with a deletion or a
 * conversion ends in a deadlock, an armed schedule write's included. An admin pin write and a
 * client or a connection leaving its space meet on the space's governance: the later one sees the
 * other's write. A share judged against the row's client refuses once a reconnect replaced it.
 */

import { beforeEach, expect, it } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import { db, toRows } from "@appstrate/db/client";
import {
  integrationConnectionShares,
  integrationConnections,
  integrationOauthClientSpaces,
  integrationOauthClients,
  integrationOrgDefaults,
  integrationPins,
  organizationMembers,
  organizations,
  packages,
  schedules,
  spacePackages,
  spaces,
} from "@appstrate/db/schema";
import { encryptCredentialEnvelope } from "@appstrate/connect";
import { truncateAll } from "../../helpers/db.ts";
import {
  authHeaders,
  createTestContext,
  createTestUser,
  type TestContext,
} from "../../helpers/auth.ts";
import { getTestApp } from "../../helpers/app.ts";
import { describeRequiresPostgres } from "../../helpers/tier.ts";
import { seedOAuthClient, seedPackage, seedSpace, seedSpacePackage } from "../../helpers/seed.ts";
import { persistCredentialBundle } from "../../../src/services/integration-connections.ts";
import { setIntegrationOAuthClientAccess } from "../../../src/services/oauth-clients.ts";
import { upsertOrgDefault } from "../../../src/services/integration-org-defaults-service.ts";
import {
  lockIntegrationGovernance,
  upsertIntegrationPin,
} from "../../../src/services/integration-pins-service.ts";
import { convertPersonalSpaceToTeam, deleteSpace } from "../../../src/services/spaces.ts";
import {
  setConnectionAccess,
  shareConnection,
  unshareConnection,
} from "../../../src/services/connection-shares.ts";
import { seedShares, testCaller } from "../../helpers/connection-shares.ts";
import type { Permission } from "../../../src/lib/permissions.ts";

const INTEGRATION = "@lockorg/svc";
const AUTH = "google";

// Separate PostgreSQL connections are required: PGlite serializes transactions.
describeRequiresPostgres(
  "a write touching a space or a client locks the space or organization before its rows",
  () => {
    let ctx: TestContext;
    let space: string;

    beforeEach(async () => {
      await truncateAll();
      ctx = await createTestContext({ orgSlug: "lockorg" });
      space = (await seedSpace({ orgId: ctx.orgId, name: "S" })).id;
      await seedPackage({ id: INTEGRATION, orgId: ctx.orgId, type: "integration" });
    });

    type Ids = { connection: string; client: string };

    /**
     * A client homed in the default space reaching `space` (a chosen team space) and an org-scoped
     * connection it minted there, made from the default space.
     */
    async function seedSpaceRow(): Promise<Ids> {
      const client = await seedOAuthClient({
        orgId: ctx.orgId,
        integrationId: INTEGRATION,
        authKey: AUTH,
        clientId: "byo-app",
        access: { spaceIds: [space] },
      });
      const [row] = await db
        .insert(integrationConnections)
        .values({
          integrationId: INTEGRATION,
          authKey: AUTH,
          accountId: "stored-account",
          orgId: ctx.orgId,
          spaceId: null,
          originSpaceId: ctx.defaultSpaceId,
          userId: ctx.user.id,
          credentialsEncrypted: encryptCredentialEnvelope({ outputs: { access_token: "old" } }),
          clientRef: client,
          label: "Connexion 1",
        })
        .returning({ id: integrationConnections.id });
      return { connection: row!.id, client };
    }

    /** `PUT …/access` withdrawing the client from `space`, its only chosen space. */
    const withdrawFromSpace = (client: string) =>
      setIntegrationOAuthClientAccess(
        ctx.orgId,
        INTEGRATION,
        client,
        { allPersonalSpaces: false, allTeamSpaces: false, spaceIds: [] },
        { configuresOrg: true, configuresSpace: () => true },
        new Set([space]),
      );

    const connectAndConfigure: ReadonlySet<Permission> = new Set<Permission>([
      "integrations:connect",
      "integrations:configure",
    ]);

    /** The first lock the concurrent change takes, held open by the test. */
    type Hold = (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<unknown>;
    const holdSpace: Hold = (tx) =>
      tx.select({ id: spaces.id }).from(spaces).where(eq(spaces.id, space)).for("update");
    // `lockOrganizationRow`: what a space deletion or creation takes first.
    const holdOrganization: Hold = (tx) =>
      tx
        .select({ id: organizations.id })
        .from(organizations)
        .where(eq(organizations.id, ctx.orgId))
        .for("no key update");

    // The first lock every client writer takes: the integration's `packages` row, as an offer
    // writer takes it exclusively.
    const holdPackage: Hold = (tx) =>
      tx
        .select({ id: packages.id })
        .from(packages)
        .where(eq(packages.id, INTEGRATION))
        .for("update");

    const writers: Record<
      string,
      {
        hold: Hold;
        write: (ids: Ids) => Promise<unknown>;
        expectDone: (ids: Ids) => Promise<void>;
      }
    > = {
      "narrowing a client's access": {
        hold: holdOrganization,
        write: ({ client }) => withdrawFromSpace(client),
        expectDone: async ({ client, connection }) => {
          expect(
            await db
              .select()
              .from(integrationOauthClientSpaces)
              .where(eq(integrationOauthClientSpaces.clientId, client)),
          ).toEqual([]);
          expect(
            await db
              .select()
              .from(integrationConnectionShares)
              .where(eq(integrationConnectionShares.connectionId, connection)),
          ).toEqual([]);
        },
      },
      "narrowing a client's access, behind the package lock": {
        hold: holdPackage,
        write: ({ client }) => withdrawFromSpace(client),
        expectDone: async ({ client }) => {
          expect(
            await db
              .select()
              .from(integrationOauthClientSpaces)
              .where(eq(integrationOauthClientSpaces.clientId, client)),
          ).toEqual([]);
        },
      },
    };

    for (const [path, { hold, write, expectDone }] of Object.entries(writers)) {
      it(`${path} waits on the space or organization lock before locking its rows`, async () => {
        const ids = await seedSpaceRow();
        const locked = Promise.withResolvers<number>();
        const release = Promise.withResolvers<void>();
        // The first lock a space deletion or creation takes, held open.
        const deletion = db.transaction(async (tx) => {
          await hold(tx);
          locked.resolve(await backendPid(tx));
          await release.promise;
        });
        const holderPid = await locked.promise;
        let settled = false;
        const outcome = write(ids).then(
          () => {
            settled = true;
            return null;
          },
          (error: unknown) => {
            settled = true;
            return error;
          },
        );
        try {
          let waiting = false;
          const deadline = Date.now() + 5000;
          while (!settled && !waiting && Date.now() < deadline) {
            waiting = await blockedBy(holderPid);
            if (!settled && !waiting) await Bun.sleep(10);
          }
          expect(settled).toBe(false);
          expect(waiting).toBe(true);
          // The deletion's cascade locks these rows next: the waiting widening must not hold them.
          await db.transaction(async (tx) => {
            await tx.execute(
              sql`SELECT 1 FROM ${integrationConnections} WHERE ${integrationConnections.id} = ${ids.connection} FOR UPDATE NOWAIT`,
            );
            await tx.execute(
              sql`SELECT 1 FROM ${integrationOauthClients} WHERE ${integrationOauthClients.id} = ${ids.client} FOR UPDATE NOWAIT`,
            );
          });
        } finally {
          release.resolve();
          await deletion;
        }
        expect(await outcome).toBeNull();
        await expectDone(ids);
      });
    }

    /**
     * With `hold` taken first, `first` waits, then `second` waits; then the hold goes. Both settle:
     * a deadlock between them would reject one with 40P01.
     */
    async function raceBehind(
      hold: Hold,
      first: () => Promise<unknown>,
      second: () => Promise<unknown>,
    ): Promise<PromiseSettledResult<unknown>[]> {
      const locked = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const holder = db.transaction(async (tx) => {
        await hold(tx);
        locked.resolve();
        await release.promise;
      });
      await locked.promise;
      const firstDone = first();
      firstDone.catch(() => {});
      await untilWaiting(1);
      const secondDone = second();
      secondDone.catch(() => {});
      await untilWaiting(2);
      release.resolve();
      await holder;
      return Promise.allSettled([firstDone, secondDone]);
    }

    /** A client homed in `space`, reaching the default space too, where a deletion moves it. */
    const seedClientHomedInSpace = () =>
      seedOAuthClient({
        orgId: ctx.orgId,
        homeSpaceId: space,
        integrationId: INTEGRATION,
        authKey: AUTH,
        clientId: "homed",
        access: { spaceIds: [ctx.defaultSpaceId] },
      });

    const homeOf = async (client: string) =>
      (
        await db
          .select({ homeSpaceId: integrationOauthClients.homeSpaceId })
          .from(integrationOauthClients)
          .where(eq(integrationOauthClients.id, client))
      )[0]?.homeSpaceId;

    it("inserting a connection through a client homed in a space being deleted deadlocks neither", async () => {
      const client = await seedClientHomedInSpace();
      const settled = await raceBehind(
        holdSpace,
        () =>
          persistCredentialBundle(
            {
              kind: "insert",
              scope: { orgId: ctx.orgId, spaceId: space },
              actor: { type: "user", id: ctx.user.id },
            },
            {
              credentials: { access_token: "fresh" },
              packageId: INTEGRATION,
              authKey: AUTH,
              accountId: "acct-raced",
              clientRef: client,
            },
          ),
        () => deleteSpace(ctx.orgId, space),
      );
      expect(settled.map((outcome) => outcome.status)).toEqual(["fulfilled", "fulfilled"]);
      expect(await homeOf(client)).toBe(ctx.defaultSpaceId);
    });

    it("sharing a connection into a space being deleted, minted through a client homed there, deadlocks neither", async () => {
      const client = await seedClientHomedInSpace();
      const [row] = await db
        .insert(integrationConnections)
        .values({
          integrationId: INTEGRATION,
          authKey: AUTH,
          accountId: "stored-account",
          orgId: ctx.orgId,
          spaceId: null,
          originSpaceId: ctx.defaultSpaceId,
          userId: ctx.user.id,
          credentialsEncrypted: encryptCredentialEnvelope({ outputs: { access_token: "t" } }),
          clientRef: client,
          label: "Connexion 1",
        })
        .returning({ id: integrationConnections.id });
      const settled = await raceBehind(
        holdSpace,
        () =>
          shareConnection({
            connectionId: row!.id,
            spaceId: space,
            integrationId: INTEGRATION,
            caller: testCaller(
              { kind: "person", binding: null, actor: { type: "user", id: ctx.user.id } },
              { spaceId: space, governs: true, permissionsIn: async () => connectAndConfigure },
            ),
          }),
        () => deleteSpace(ctx.orgId, space),
      );
      expect(settled.map((outcome) => outcome.status)).toEqual(["fulfilled", "fulfilled"]);
      expect(await homeOf(client)).toBe(ctx.defaultSpaceId);
    });

    it("sharing a connection into a personal space being converted, minted through a client it withdraws, deadlocks neither", async () => {
      const owner = await createTestUser();
      const personal = (
        await seedSpace({
          orgId: ctx.orgId,
          name: "Orphaned",
          ownerUserId: owner.id,
          orphanedAt: new Date(),
          visibility: "private",
        })
      ).id;
      const client = await seedOAuthClient({
        orgId: ctx.orgId,
        integrationId: INTEGRATION,
        authKey: AUTH,
        clientId: "personal-axis",
        access: { allPersonalSpaces: true },
      });
      const [row] = await db
        .insert(integrationConnections)
        .values({
          integrationId: INTEGRATION,
          authKey: AUTH,
          accountId: "stored-account",
          orgId: ctx.orgId,
          spaceId: null,
          originSpaceId: ctx.defaultSpaceId,
          userId: ctx.user.id,
          credentialsEncrypted: encryptCredentialEnvelope({ outputs: { access_token: "t" } }),
          clientRef: client,
          label: "Connexion 1",
        })
        .returning({ id: integrationConnections.id });
      // The share locks the client, then waits on its owner's member row, before the space.
      const holdOwner: Hold = (tx) =>
        tx
          .select({ userId: organizationMembers.userId })
          .from(organizationMembers)
          .where(
            and(
              eq(organizationMembers.orgId, ctx.orgId),
              eq(organizationMembers.userId, ctx.user.id),
            ),
          )
          .for("update");
      const [share, conversion] = await raceBehind(
        holdOwner,
        () =>
          shareConnection({
            connectionId: row!.id,
            spaceId: personal,
            integrationId: INTEGRATION,
            caller: testCaller(
              { kind: "person", binding: null, actor: { type: "user", id: ctx.user.id } },
              { spaceId: personal, governs: true, permissionsIn: async () => connectAndConfigure },
            ),
          }),
        () => convertPersonalSpaceToTeam(ctx.orgId, personal),
      );
      // The share ran first, into a space still personal: refused, never a deadlock.
      expect(share!.status).toBe("rejected");
      expect(((share as PromiseRejectedResult).reason as { status?: number }).status).toBe(400);
      expect(conversion!.status).toBe("fulfilled");
    });

    /** The backend serving `tx`, whose locks a writer may wait on. */
    async function backendPid(
      tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
    ): Promise<number> {
      return toRows<{ pid: number }>(await tx.execute(sql`SELECT pg_backend_pid() AS pid`))[0]!.pid;
    }

    /** Does a session wait on a lock backend `pid` holds? */
    async function blockedBy(pid: number): Promise<boolean> {
      const [row] = toRows<{ blocked: boolean }>(
        await db.execute(sql`SELECT EXISTS (SELECT 1 FROM pg_stat_activity
          WHERE ${pid}::int = ANY(pg_blocking_pids(pid))) AS blocked`),
      );
      return row!.blocked;
    }

    /** Wait until a session waits on a lock backend `pid` holds, failing once `settled()` is true. */
    async function untilBlockedBy(pid: number, settled: () => boolean): Promise<void> {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && !settled()) {
        if (await blockedBy(pid)) return;
        await Bun.sleep(10);
      }
      throw new Error(`no session waited on backend ${pid}'s locks`);
    }

    /** Wait until `n` other sessions wait on a lock. */
    async function untilWaiting(n: number): Promise<void> {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const [row] = toRows<{ waiting: number }>(
          await db.execute(sql`
            SELECT count(*)::int AS waiting FROM pg_stat_activity
            WHERE datname = current_database() AND pid <> pg_backend_pid()
              AND wait_event_type = 'Lock'`),
        );
        if (row!.waiting >= n) return;
        await Bun.sleep(10);
      }
      throw new Error(`fewer than ${n} sessions waiting on a lock`);
    }

    it("deleting the home of a client, its access narrowed and an armed schedule written meanwhile, deadlocks none of them", async () => {
      const agent = "@lockorg/agent";
      await seedPackage({ id: agent, orgId: ctx.orgId, type: "agent" });
      const home = (await seedSpace({ orgId: ctx.orgId, name: "Home" })).id;
      // Homed in the space deleted, reaching `space`, where a member pin names what it minted.
      const client = await seedOAuthClient({
        orgId: ctx.orgId,
        homeSpaceId: home,
        integrationId: INTEGRATION,
        authKey: AUTH,
        clientId: "byo-app",
        access: { spaceIds: [space] },
      });
      const [minted] = await db
        .insert(integrationConnections)
        .values({
          integrationId: INTEGRATION,
          authKey: AUTH,
          accountId: "stored-account",
          orgId: ctx.orgId,
          spaceId: null,
          originSpaceId: space,
          userId: ctx.user.id,
          credentialsEncrypted: encryptCredentialEnvelope({ outputs: { access_token: "t" } }),
          clientRef: client,
          label: "Connexion 1",
        })
        .returning({ id: integrationConnections.id });
      await db.insert(integrationPins).values({
        spaceId: space,
        packageId: agent,
        integrationId: INTEGRATION,
        userId: ctx.user.id,
        connectionIds: [minted!.id],
      });

      // An armed schedule write: the governance first, its insert after.
      const governed = Promise.withResolvers<void>();
      const insert = Promise.withResolvers<void>();
      const scheduleWrite = db.transaction(async (tx) => {
        await lockIntegrationGovernance(tx, space, INTEGRATION);
        governed.resolve();
        await insert.promise;
        await tx.insert(schedules).values({
          id: "sched_lockorder",
          cronExpression: "0 * * * *",
          orgId: ctx.orgId,
          spaceId: space,
          packageId: agent,
          userId: ctx.user.id,
        });
      });
      await governed.promise;
      const deletion = deleteSpace(ctx.orgId, home);
      await untilWaiting(1);
      const narrowing = setIntegrationOAuthClientAccess(
        ctx.orgId,
        INTEGRATION,
        client,
        { allPersonalSpaces: false, allTeamSpaces: false, spaceIds: [] },
        { configuresOrg: true, configuresSpace: () => true },
        new Set([home, space]),
      );
      await untilWaiting(2);
      insert.resolve();

      const settled = await Promise.allSettled([scheduleWrite, deletion, narrowing]);
      expect(settled.map((outcome) => outcome.status)).toEqual([
        "fulfilled",
        "fulfilled",
        "fulfilled",
      ]);
      // The client moved to the space it reached, the pin kept.
      const [moved] = await db
        .select({ homeSpaceId: integrationOauthClients.homeSpaceId })
        .from(integrationOauthClients)
        .where(eq(integrationOauthClients.id, client));
      expect(moved).toEqual({ homeSpaceId: space });
      expect(
        await db.select({ id: schedules.id }).from(schedules).where(eq(schedules.spaceId, space)),
      ).toEqual([{ id: "sched_lockorder" }]);
    });

    it("connecting in a space being deleted through the adoption a client homed there merges into deadlocks neither", async () => {
      const target = (await seedSpace({ orgId: ctx.orgId, name: "T" })).id;
      // G, homed in the space, reaches T, which holds K, an adoption of the same platform client
      // reaching the space: the deletion merges G into K.
      const merging = await seedOAuthClient({
        orgId: ctx.orgId,
        homeSpaceId: space,
        integrationId: INTEGRATION,
        authKey: AUTH,
        systemClientRef: "sys",
        access: { spaceIds: [target] },
      });
      const kept = await seedOAuthClient({
        orgId: ctx.orgId,
        homeSpaceId: target,
        integrationId: INTEGRATION,
        authKey: AUTH,
        systemClientRef: "sys",
        access: { spaceIds: [space] },
      });
      // A connect in the space through K: the client "share", then the space "key share".
      const clientHeld = Promise.withResolvers<void>();
      const insert = Promise.withResolvers<void>();
      const connect = db.transaction(async (tx) => {
        await tx
          .select({ id: integrationOauthClients.id })
          .from(integrationOauthClients)
          .where(eq(integrationOauthClients.id, kept))
          .for("share");
        clientHeld.resolve();
        await insert.promise;
        await tx
          .select({ id: spaces.id })
          .from(spaces)
          .where(eq(spaces.id, space))
          .for("key share");
      });
      await clientHeld.promise;
      const deletion = deleteSpace(ctx.orgId, space);
      await untilWaiting(1);
      insert.resolve();

      const settled = await Promise.allSettled([connect, deletion]);
      expect(settled.map((outcome) => outcome.status)).toEqual(["fulfilled", "fulfilled"]);
      expect(await homeOf(merging)).toBeUndefined();
      expect(await homeOf(kept)).toBe(target);
    });

    it("deleting a space while an armed schedule is written there, its agent's placement row locked first, deadlocks neither", async () => {
      const agent = "@lockorg/agent";
      await seedPackage({ id: agent, orgId: ctx.orgId, type: "agent" });
      await seedSpacePackage(space, agent);
      // Homed in the space, a member pin there naming what it minted: the deletion takes the
      // governance of (space, integration).
      const client = await seedClientHomedInSpace();
      const [minted] = await db
        .insert(integrationConnections)
        .values({
          integrationId: INTEGRATION,
          authKey: AUTH,
          accountId: "stored-account",
          orgId: ctx.orgId,
          spaceId: null,
          originSpaceId: space,
          userId: ctx.user.id,
          credentialsEncrypted: encryptCredentialEnvelope({ outputs: { access_token: "t" } }),
          clientRef: client,
          label: "Connexion 1",
        })
        .returning({ id: integrationConnections.id });
      await db.insert(integrationPins).values({
        spaceId: space,
        packageId: agent,
        integrationId: INTEGRATION,
        userId: ctx.user.id,
        connectionIds: [minted!.id],
      });

      // An armed schedule write: the agent's placement row, the governance, then its insert.
      const placed = Promise.withResolvers<void>();
      const govern = Promise.withResolvers<void>();
      const scheduleWrite = db.transaction(async (tx) => {
        await tx
          .select({ id: spacePackages.packageId })
          .from(spacePackages)
          .where(and(eq(spacePackages.spaceId, space), eq(spacePackages.packageId, agent)))
          .for("update");
        placed.resolve();
        await govern.promise;
        await lockIntegrationGovernance(tx, space, INTEGRATION);
        await tx.insert(schedules).values({
          id: "sched_deleted_space",
          cronExpression: "0 * * * *",
          orgId: ctx.orgId,
          spaceId: space,
          packageId: agent,
          userId: ctx.user.id,
        });
      });
      await placed.promise;
      const deletion = deleteSpace(ctx.orgId, space);
      await untilWaiting(1);
      govern.resolve();

      const settled = await Promise.allSettled([scheduleWrite, deletion]);
      expect(settled.map((outcome) => outcome.status)).toEqual(["fulfilled", "fulfilled"]);
      expect(await db.select().from(spaces).where(eq(spaces.id, space))).toEqual([]);
    });

    it("converting a personal space while an armed schedule is written there deadlocks neither", async () => {
      const agent = "@lockorg/agent";
      await seedPackage({ id: agent, orgId: ctx.orgId, type: "agent" });
      const owner = await createTestUser();
      const personal = (
        await seedSpace({
          orgId: ctx.orgId,
          name: "Orphaned",
          ownerUserId: owner.id,
          orphanedAt: new Date(),
          visibility: "private",
        })
      ).id;
      // Reaching the personal space only through `all_personal_spaces`, so the conversion
      // withdraws it, and a member pin there names what it minted.
      const client = await seedOAuthClient({
        orgId: ctx.orgId,
        integrationId: INTEGRATION,
        authKey: AUTH,
        clientId: "byo-app",
        access: { allPersonalSpaces: true },
      });
      const [minted] = await db
        .insert(integrationConnections)
        .values({
          integrationId: INTEGRATION,
          authKey: AUTH,
          accountId: "stored-account",
          orgId: ctx.orgId,
          spaceId: null,
          originSpaceId: personal,
          userId: owner.id,
          credentialsEncrypted: encryptCredentialEnvelope({ outputs: { access_token: "t" } }),
          clientRef: client,
          label: "Connexion 1",
        })
        .returning({ id: integrationConnections.id });
      await db.insert(integrationPins).values({
        spaceId: personal,
        packageId: agent,
        integrationId: INTEGRATION,
        userId: owner.id,
        connectionIds: [minted!.id],
      });

      // An armed schedule write: the governance first, its insert (which key-shares the space
      // row) after.
      const governed = Promise.withResolvers<void>();
      const insert = Promise.withResolvers<void>();
      const scheduleWrite = db.transaction(async (tx) => {
        await lockIntegrationGovernance(tx, personal, INTEGRATION);
        governed.resolve();
        await insert.promise;
        await tx.insert(schedules).values({
          id: "sched_conversion",
          cronExpression: "0 * * * *",
          orgId: ctx.orgId,
          spaceId: personal,
          packageId: agent,
          userId: owner.id,
        });
      });
      await governed.promise;
      const conversion = convertPersonalSpaceToTeam(ctx.orgId, personal);
      await untilWaiting(1);
      insert.resolve();

      const settled = await Promise.allSettled([scheduleWrite, conversion]);
      expect(settled.map((outcome) => outcome.status)).toEqual(["fulfilled", "fulfilled"]);
      const [converted] = await db
        .select({ ownerUserId: spaces.ownerUserId })
        .from(spaces)
        .where(eq(spaces.id, personal));
      expect(converted).toEqual({ ownerUserId: null });
      expect(
        await db
          .select({ id: schedules.id })
          .from(schedules)
          .where(eq(schedules.spaceId, personal)),
      ).toEqual([{ id: "sched_conversion" }]);
    });

    it("moving a package's home into a space being deleted deadlocks neither", async () => {
      const skill = "@lockorg/moved";
      await seedPackage({ id: skill, orgId: ctx.orgId, type: "skill" });
      // The deletion waits on the organization row; the move, queued behind it there, must not
      // already hold the key share on the space row the deletion locks next.
      const [deletion, move] = await raceBehind(
        holdOrganization,
        () => deleteSpace(ctx.orgId, space),
        async () =>
          getTestApp().request(`/api/packages/${skill}/home`, {
            method: "PUT",
            headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
            body: JSON.stringify({ home_space_id: space }),
          }),
      );
      expect(deletion!.status).toBe("fulfilled");
      expect(move!.status).toBe("fulfilled");
      // The space is gone by the time the move reads it under the organization row.
      expect((move as PromiseFulfilledResult<Response>).value.status).toBe(404);
      const [row] = await db
        .select({ homeSpaceId: packages.homeSpaceId })
        .from(packages)
        .where(eq(packages.id, skill));
      expect(row).toEqual({ homeSpaceId: ctx.defaultSpaceId });
    });

    /** An agent active in `space` and the connection `seedSpaceRow` mints, shared into it. */
    async function seedPinnable(): Promise<Ids & { agent: string }> {
      const agent = "@lockorg/pinned";
      await seedPackage({ id: agent, orgId: ctx.orgId, type: "agent", homeSpaceId: space });
      await seedSpacePackage(space, agent);
      const ids = await seedSpaceRow();
      await seedShares(ids.connection, [space]);
      return { ...ids, agent };
    }

    /**
     * A transaction holding the governance of (`space`, integration), as a pin write or a client
     * leaving takes it, after `write`: resolves once both are done, with the holder's backend.
     */
    async function holdGovernance(write: (tx: Parameters<Hold>[0]) => Promise<unknown>) {
      const locked = Promise.withResolvers<number>();
      const release = Promise.withResolvers<void>();
      const holder = db.transaction(async (tx) => {
        await lockIntegrationGovernance(tx, space, INTEGRATION);
        await write(tx);
        locked.resolve(await backendPid(tx));
        await release.promise;
      });
      holder.catch(locked.reject);
      return { pid: await locked.promise, release: () => release.resolve(), holder };
    }

    it("an admin pin write waits on the governance a client leaving the space holds, then finds its target gone (404)", async () => {
      const { client, connection, agent } = await seedPinnable();
      // The client leaving `space`, its governance held: its chosen space and shares there go.
      const leaving = await holdGovernance(async (tx) => {
        await tx
          .delete(integrationOauthClientSpaces)
          .where(eq(integrationOauthClientSpaces.clientId, client));
        await tx
          .delete(integrationConnectionShares)
          .where(eq(integrationConnectionShares.connectionId, connection));
      });
      let settled = false;
      const pin = upsertIntegrationPin({ orgId: ctx.orgId, spaceId: space }, INTEGRATION, {
        agentPackageId: agent,
        connectionIds: [connection],
        allowAdditionalConnections: false,
      }).finally(() => (settled = true));
      pin.catch(() => {});
      try {
        await untilBlockedBy(leaving.pid, () => settled);
      } finally {
        leaving.release();
        await leaving.holder;
      }
      await expect(pin).rejects.toMatchObject({ status: 404 });
      expect(
        await db.select().from(integrationPins).where(eq(integrationPins.spaceId, space)),
      ).toEqual([]);
    });

    it("an org default write waits on the governance a client leaving the space holds, then finds its target gone (404)", async () => {
      const { client, connection } = await seedPinnable();
      const leaving = await holdGovernance(async (tx) => {
        await tx
          .delete(integrationOauthClientSpaces)
          .where(eq(integrationOauthClientSpaces.clientId, client));
        await tx
          .delete(integrationConnectionShares)
          .where(eq(integrationConnectionShares.connectionId, connection));
      });
      let settled = false;
      const orgDefault = upsertOrgDefault({ orgId: ctx.orgId, spaceId: space }, INTEGRATION, {
        connectionIds: [connection],
        enforce: false,
      }).finally(() => (settled = true));
      orgDefault.catch(() => {});
      try {
        await untilBlockedBy(leaving.pid, () => settled);
      } finally {
        leaving.release();
        await leaving.holder;
      }
      await expect(orgDefault).rejects.toMatchObject({ status: 404 });
      expect(
        await db
          .select()
          .from(integrationOrgDefaults)
          .where(eq(integrationOrgDefaults.spaceId, space)),
      ).toEqual([]);
    });

    it("a client leaving a space while an admin pin there is written waits on its governance, then refuses (409)", async () => {
      const { client, connection, agent } = await seedPinnable();
      const pinning = await holdGovernance((tx) =>
        tx.insert(integrationPins).values({
          spaceId: space,
          packageId: agent,
          integrationId: INTEGRATION,
          userId: null,
          connectionIds: [connection],
        }),
      );
      let settled = false;
      const narrowing = withdrawFromSpace(client).finally(() => (settled = true));
      narrowing.catch(() => {});
      try {
        await untilBlockedBy(pinning.pid, () => settled);
      } finally {
        pinning.release();
        await pinning.holder;
      }
      await expect(narrowing).rejects.toMatchObject({ status: 409, code: "connection_pinned" });
      expect(
        await db
          .select({ spaceId: integrationOauthClientSpaces.spaceId })
          .from(integrationOauthClientSpaces)
          .where(eq(integrationOauthClientSpaces.clientId, client)),
      ).toEqual([{ spaceId: space }]);
    });

    /** The connection's owner, from no space. */
    const owner = (permissions: ReadonlySet<Permission> = new Set()) =>
      testCaller(
        { kind: "person", binding: null, actor: { type: "user", id: ctx.user.id } },
        { permissionsIn: async () => permissions },
      );

    const sharesIn = async (connection: string) =>
      (
        await db
          .select({ spaceId: integrationConnectionShares.spaceId })
          .from(integrationConnectionShares)
          .where(eq(integrationConnectionShares.connectionId, connection))
      ).map((share) => share.spaceId);

    for (const [door, withdraw] of [
      [
        "an unshare",
        (connection: string) =>
          unshareConnection({
            connectionId: connection,
            spaceId: space,
            integrationId: INTEGRATION,
            caller: owner(),
          }),
      ],
      [
        "an access change",
        (connection: string) =>
          setConnectionAccess({
            connectionId: connection,
            integrationId: INTEGRATION,
            caller: owner(),
            access: { allTeamSpaces: false, spaceIds: [] },
          }),
      ],
    ] as const) {
      it(`${door} withdrawing a connection waits on the governance of an admin pin written in the space it leaves, then refuses (409)`, async () => {
        const { connection, agent } = await seedPinnable();
        const pinning = await holdGovernance((tx) =>
          tx.insert(integrationPins).values({
            spaceId: space,
            packageId: agent,
            integrationId: INTEGRATION,
            userId: null,
            connectionIds: [connection],
          }),
        );
        let settled = false;
        const withdrawal = withdraw(connection).finally(() => (settled = true));
        withdrawal.catch(() => {});
        try {
          await untilBlockedBy(pinning.pid, () => settled);
        } finally {
          pinning.release();
          await pinning.holder;
        }
        await expect(withdrawal).rejects.toMatchObject({ status: 409, code: "connection_pinned" });
        expect(await sharesIn(connection)).toEqual([space]);
      });
    }

    for (const [door, write] of [
      [
        "a share",
        (connection: string) =>
          shareConnection({
            connectionId: connection,
            spaceId: space,
            integrationId: INTEGRATION,
            caller: owner(connectAndConfigure),
          }),
      ],
      [
        "an access change",
        (connection: string) =>
          setConnectionAccess({
            connectionId: connection,
            integrationId: INTEGRATION,
            caller: owner(connectAndConfigure),
            access: { allTeamSpaces: false, spaceIds: [space] },
          }),
      ],
    ] as const) {
      it(`${door} judged against the client a concurrent reconnect replaced refuses (409), sharing nothing`, async () => {
        const { connection } = await seedSpaceRow();
        const narrow = await seedOAuthClient({
          orgId: ctx.orgId,
          integrationId: INTEGRATION,
          authKey: AUTH,
          clientId: "narrow-app",
        });
        // A reconnect re-stamping the row through a client that does not reach `space`, held open.
        const locked = Promise.withResolvers<number>();
        const release = Promise.withResolvers<void>();
        const reconnect = db.transaction(async (tx) => {
          await tx
            .update(integrationConnections)
            .set({ clientRef: narrow })
            .where(eq(integrationConnections.id, connection));
          locked.resolve(await backendPid(tx));
          await release.promise;
        });
        const pid = await locked.promise;
        let settled = false;
        const done = write(connection).finally(() => (settled = true));
        done.catch(() => {});
        try {
          await untilBlockedBy(pid, () => settled);
        } finally {
          release.resolve();
          await reconnect;
        }
        await expect(done).rejects.toMatchObject({
          status: 409,
          code: "connection_modified_concurrently",
        });
        expect(await sharesIn(connection)).toEqual([]);
      });
    }
  },
);
