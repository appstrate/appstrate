// SPDX-License-Identifier: Apache-2.0

/**
 * Lock order against a space or organization change. A space deletion locks the organization row
 * (which orders it with space creation and with the access of the OAuth clients), then the space,
 * then cascades to its connections, shares and homed clients. Inserting an org-scoped connection
 * (its `origin_space_id` foreign key share-locks the space) and sharing a row into a space wait on
 * the space; narrowing a client's access (`setIntegrationOAuthClientAccess`, which deletes the
 * shares and disables the schedules of the spaces it leaves) waits on the organization row. In every
 * case the write must hold none of the connection or client rows while it waits, or it would
 * deadlock against the cascade that locks them next.
 */

import { beforeEach, expect, it } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { db, toRows } from "@appstrate/db/client";
import {
  integrationConnectionShares,
  integrationConnections,
  integrationOauthClientSpaces,
  integrationOauthClients,
  organizations,
  packages,
  spaces,
} from "@appstrate/db/schema";
import { encryptCredentialEnvelope } from "@appstrate/connect";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { describeRequiresPostgres } from "../../helpers/tier.ts";
import { seedOAuthClient, seedPackage, seedSpace } from "../../helpers/seed.ts";
import { persistCredentialBundle } from "../../../src/services/integration-connections.ts";
import { setIntegrationOAuthClientAccess } from "../../../src/services/oauth-clients.ts";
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
        write: ({ client }) =>
          setIntegrationOAuthClientAccess(
            ctx.orgId,
            INTEGRATION,
            client,
            { personalSpaces: "none", allTeamSpaces: false, spaceIds: [] },
            { configuresOrg: true, configuresSpace: () => true },
          ),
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
        write: ({ client }) =>
          setIntegrationOAuthClientAccess(
            ctx.orgId,
            INTEGRATION,
            client,
            { personalSpaces: "none", allTeamSpaces: false, spaceIds: [] },
            { configuresOrg: true, configuresSpace: () => true },
          ),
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
  },
);
