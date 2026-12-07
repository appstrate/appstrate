// SPDX-License-Identifier: Apache-2.0

/**
 * Lock order against a space or organization change. A space deletion locks what its homed clients'
 * writers lock, in their order: their integrations' `packages` rows, the organization row (which
 * orders it with space creation and with the access of the OAuth clients), their rows and the
 * governance of the member pins naming the connections they minted; then the space, then it
 * cascades to its connections, shares and homed clients. Inserting an org-scoped connection (its
 * `origin_space_id` foreign key share-locks the space) and sharing a row into a space wait on the
 * space; narrowing a client's access (`setIntegrationOAuthClientAccess`, the `PUT …/access` door,
 * which deletes the shares and disables the schedules of the spaces it leaves) waits on the
 * organization row. In every case the write must hold none of the connection or client rows while
 * it waits, or it would deadlock against the cascade that locks them next. Neither a deletion nor a
 * conversion of a personal space holds a lock an armed schedule write's insert waits on while it
 * waits on that write's governance.
 */

import { beforeEach, expect, it } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { db, toRows } from "@appstrate/db/client";
import {
  integrationConnectionShares,
  integrationConnections,
  integrationOauthClientSpaces,
  integrationOauthClients,
  integrationPins,
  organizations,
  packages,
  schedules,
  spaces,
} from "@appstrate/db/schema";
import { encryptCredentialEnvelope } from "@appstrate/connect";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext, createTestUser, type TestContext } from "../../helpers/auth.ts";
import { describeRequiresPostgres } from "../../helpers/tier.ts";
import { seedOAuthClient, seedPackage, seedSpace } from "../../helpers/seed.ts";
import { persistCredentialBundle } from "../../../src/services/integration-connections.ts";
import { setIntegrationOAuthClientAccess } from "../../../src/services/oauth-clients.ts";
import { lockIntegrationGovernance } from "../../../src/services/integration-pins-service.ts";
import { convertPersonalSpaceToTeam, deleteSpace } from "../../../src/services/spaces.ts";
import { shareConnection } from "../../../src/services/connection-shares.ts";
import { testCaller } from "../../helpers/connection-shares.ts";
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
      "an insert": {
        hold: holdSpace,
        write: () =>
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
              accountId: "acct-inserted",
            },
          ),
        expectDone: async () => {
          const [row] = await db
            .select({
              spaceId: integrationConnections.spaceId,
              originSpaceId: integrationConnections.originSpaceId,
            })
            .from(integrationConnections)
            .where(eq(integrationConnections.accountId, "acct-inserted"));
          expect(row).toEqual({ spaceId: null, originSpaceId: space });
        },
      },
      "a share": {
        hold: holdSpace,
        write: ({ connection }) =>
          shareConnection({
            connectionId: connection,
            spaceId: space,
            integrationId: INTEGRATION,
            caller: testCaller(
              { kind: "person", binding: null, actor: { type: "user", id: ctx.user.id } },
              { spaceId: space, governs: true, permissionsIn: async () => connectAndConfigure },
            ),
          }),
        expectDone: async ({ connection }) => {
          const rows = await db
            .select({ spaceId: integrationConnectionShares.spaceId })
            .from(integrationConnectionShares)
            .where(eq(integrationConnectionShares.connectionId, connection));
          expect(rows).toEqual([{ spaceId: space }]);
        },
      },
    };

    for (const [path, { hold, write, expectDone }] of Object.entries(writers)) {
      it(`${path} waits on the space or organization lock before locking its rows`, async () => {
        const ids = await seedSpaceRow();
        const locked = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        // The first lock a space deletion or creation takes, held open.
        const deletion = db.transaction(async (tx) => {
          await hold(tx);
          locked.resolve();
          await release.promise;
        });
        await locked.promise;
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
            const rows = toRows<{ waiting: boolean }>(
              await db.execute(sql`
              SELECT EXISTS (SELECT 1 FROM pg_stat_activity
                WHERE datname = current_database() AND pid <> pg_backend_pid()
                  AND wait_event_type = 'Lock') AS waiting
            `),
            );
            waiting = rows[0]!.waiting;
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
  },
);
