#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0

/**
 * 0043 — space-tier auto-provisioned (DCR/CIMD) OAuth clients moved to their org tier:
 *
 *   set -a && . ./.env && set +a && \
 *     bun scripts/migration/0043-promote-auto-clients-to-org.ts [--apply]
 *
 * An auto-provisioned client lives at the org tier, one per (integration, auth, issuer). Each such
 * key holding a space-tier client gets one winner among all its clients, org tier included: the one
 * minting the most connections, a tie going to the org-tier client, then the oldest, then the
 * smallest id. Every other client of the key is merged into the winner: its connections are
 * re-pointed (`client_ref`) and flagged `needs_reconnection` (their refresh token belongs to the
 * merged registration), then it is deleted. A space-tier winner is then moved to the org tier, as a
 * space admin's promotion does, once the org-tier client it beat is gone (one auto client per key
 * and tier): the default of its auth unless the org tier holds one or it is keyed by an issuer.
 * The user-owned rows of the
 * whole key are widened to org scope (`widenConnections` of `0041`), each recorded as a `system`
 * `integration.connection.scope_widened` audit row in the space it left; end users' rows stay in
 * their space.
 *
 * Run in the deploy window after `0044` and `0041`, the app stopped until `0045` has run (a schedule
 * fire answering `must_choose_connection` in between disables its schedule), `pg_dump` first.
 * Targets `DATABASE_URL` or `PGLITE_DATA_DIR`, exits 2 with neither (`lib/database-target.ts`).
 * One transaction per organization; dry run by default (each rolled back), `--apply` commits
 * each. With `--apply`, the space-tier auto clients left must be 0, else it exits 1. Idempotent: a
 * second run finds nothing to promote.
 *
 * Raw SQL on the schema of drizzle `0125` (beta.74's last entry), where it runs: drizzle `0128`
 * refuses to apply while a space-tier auto-provisioned client remains.
 */

import { parseArgs } from "node:util";
import { sql, type SQL } from "drizzle-orm";
import { getErrorMessage } from "@appstrate/core/errors";
import { widenConnections, type WidenedConnection } from "./0041-widen-connections-to-org-scope.ts";
import { describeDatabaseTarget, exitUnlessDatabaseNamed } from "./lib/database-target.ts";

class DryRunRollback extends Error {}

/** The space-tier auto-provisioned clients. Table-qualified: never alias the table. */
export const SPACE_AUTO: SQL = sql`integration_oauth_clients.auto_provisioned
  AND integration_oauth_clients.space_id IS NOT NULL`;

export interface OrgAutoClientReport {
  orgId: string;
  /** Space-tier clients moved to the org tier. */
  promoted: number;
  /** Clients (either tier) deleted after their connections moved to the winner. */
  merged: number;
  /** Connections re-pointed to a winner and flagged `needs_reconnection`. */
  repointed: number;
  /** User-owned connections widened to org scope. */
  widened: number;
}

interface ClientRow {
  id: string;
  space_id: string | null;
  issuer: string | null;
  created_ms: string | number;
}

const idList = (ids: string[]): SQL =>
  sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  );

export async function runPromoteAutoClientsToOrg(options: {
  apply: boolean;
  out: (line: string) => void;
}): Promise<OrgAutoClientReport[]> {
  const { apply, out } = options;
  // Imported here: `@appstrate/db/client` opens its database on import, after the entry point's guard.
  const { db, toRows } = await import("@appstrate/db/client");
  out(await describeDatabaseTarget());

  const groups = toRows<{
    org_id: string;
    integration_id: string;
    auth_key: string;
    issuer: string;
    n: number;
  }>(
    await db.execute(sql`SELECT org_id, integration_package_id AS integration_id, auth_key,
        coalesce(issuer, '') AS issuer, count(*)::int AS n
      FROM integration_oauth_clients WHERE ${SPACE_AUTO}
      GROUP BY org_id, integration_package_id, auth_key, coalesce(issuer, '')
      ORDER BY org_id, integration_package_id, auth_key, coalesce(issuer, '')`),
  );
  out(`to promote: ${groups.reduce((sum, group) => sum + group.n, 0)}`);

  const reports: OrgAutoClientReport[] = [];
  for (const orgId of [...new Set(groups.map((group) => group.org_id))]) {
    const report: OrgAutoClientReport = {
      orgId,
      promoted: 0,
      merged: 0,
      repointed: 0,
      widened: 0,
    };
    try {
      await db.transaction(async (tx) => {
        await tx.execute("SET LOCAL lock_timeout = '5s'");
        await tx.execute("SET LOCAL statement_timeout = '300s'");
        const widened: WidenedConnection[] = [];
        for (const group of groups.filter((g) => g.org_id === orgId)) {
          const ofKey = sql`org_id = ${orgId}
            AND integration_package_id = ${group.integration_id}
            AND auth_key = ${group.auth_key}
            AND auto_provisioned
            AND coalesce(issuer, '') = ${group.issuer}`;
          // A space deletion's order: the spaces, then their clients, then the connections.
          const spaceIds = toRows<{ space_id: string }>(
            await tx.execute(sql`SELECT DISTINCT space_id FROM integration_oauth_clients
              WHERE ${ofKey} AND space_id IS NOT NULL`),
          ).map((row) => row.space_id);
          if (spaceIds.length > 0) {
            await tx.execute(
              sql`SELECT id FROM spaces WHERE id IN (${idList(spaceIds)}) ORDER BY id FOR KEY SHARE`,
            );
          }
          const clients = toRows<ClientRow>(
            await tx.execute(sql`SELECT id, space_id, issuer,
                floor(extract(epoch FROM created_at) * 1000)::bigint::text AS created_ms
              FROM integration_oauth_clients WHERE ${ofKey} ORDER BY id FOR UPDATE`),
          );
          if (!clients.some((client) => client.space_id !== null)) continue;
          const ids = clients.map((client) => client.id);

          const counts = toRows<{ client_ref: string; n: number }>(
            await tx.execute(sql`SELECT client_ref, count(*)::int AS n FROM integration_connections
              WHERE client_ref IN (${idList(ids)}) GROUP BY client_ref`),
          );
          const countOf = (id: string) => counts.find((row) => row.client_ref === id)?.n ?? 0;
          const winner = [...clients].sort(
            (a, b) =>
              countOf(b.id) - countOf(a.id) ||
              Number(a.space_id !== null) - Number(b.space_id !== null) ||
              Number(a.created_ms) - Number(b.created_ms) ||
              a.id.localeCompare(b.id),
          )[0]!;
          const losers = clients.filter((client) => client.id !== winner.id).map((l) => l.id);
          if (losers.length > 0) {
            const repointed = toRows<{ id: string }>(
              await tx.execute(sql`UPDATE integration_connections
                SET client_ref = ${winner.id}, needs_reconnection = true, updated_at = now()
                WHERE client_ref IN (${idList(losers)}) RETURNING id`),
            );
            report.repointed += repointed.length;
            await tx.execute(
              sql`DELETE FROM integration_oauth_clients WHERE id IN (${idList(losers)})`,
            );
            report.merged += losers.length;
          }
          if (winner.space_id !== null) {
            // Its space is locked above; the connections it minted are widened below.
            const orgDefault = toRows<{ id: string }>(
              await tx.execute(sql`SELECT id FROM integration_oauth_clients
                WHERE org_id = ${orgId} AND space_id IS NULL
                  AND integration_package_id = ${group.integration_id}
                  AND auth_key = ${group.auth_key} AND is_default
                LIMIT 1`),
            )[0];
            await tx.execute(sql`UPDATE integration_oauth_clients
              SET space_id = NULL,
                is_default = ${winner.issuer === null && orgDefault === undefined},
                updated_at = now()
              WHERE id = ${winner.id}`);
            report.promoted++;
          }

          widened.push(
            ...(await widenConnections(tx, sql`integration_connections.client_ref = ${winner.id}`)),
          );
        }
        report.widened = widened.length;
        for (const w of widened) {
          await tx.execute(sql`INSERT INTO audit_events
              (org_id, space_id, actor_type, action, resource_type, resource_id, before, after)
            VALUES (${orgId}, ${w.previousSpaceId}, 'system', 'integration.connection.scope_widened',
              'integration_connection', ${w.id},
              ${JSON.stringify({ spaceId: w.previousSpaceId, label: w.previousLabel })}::jsonb,
              ${JSON.stringify({ originSpaceId: w.previousSpaceId, label: w.label })}::jsonb)`);
        }
        out(
          `org ${orgId}: promoted ${report.promoted}, merged ${report.merged}, re-pointed ${report.repointed}, widened ${report.widened}`,
        );
        if (!apply) throw new DryRunRollback();
      });
    } catch (error) {
      if (!(error instanceof DryRunRollback)) throw error;
    }
    reports.push(report);
  }
  if (!apply) {
    out("0043: DRY RUN — rolled back, nothing written. Re-run with --apply to commit.");
    return reports;
  }
  const [left] = toRows<{ n: number }>(
    await db.execute(
      sql`SELECT count(*)::int AS n FROM integration_oauth_clients WHERE ${SPACE_AUTO}`,
    ),
  );
  out(`space-tier auto clients left: ${left!.n}`);
  if (left!.n !== 0) throw new Error("space-tier auto clients are left");
  out("0043: APPLIED — committed.");
  return reports;
}

if (import.meta.main) {
  exitUnlessDatabaseNamed();
  let code = 1;
  let closeDb: (() => Promise<void>) | undefined;
  try {
    const { values } = parseArgs({
      args: process.argv.slice(2),
      options: { apply: { type: "boolean" } },
      strict: true,
    });
    const apply = values.apply === true;
    ({ closeDb } = await import("@appstrate/db/client"));
    const out = (line: string) => process.stdout.write(`${line}\n`);
    out(`0043 — ${apply ? "APPLY" : "DRY RUN"}`);
    await runPromoteAutoClientsToOrg({ apply, out });
    code = 0;
  } catch (error) {
    process.stdout.write(
      `0043: FAILED — ${getErrorMessage(error)}. The failing organization is rolled back; with --apply, those before it stay committed and a re-run promotes what is left.\n`,
    );
  } finally {
    await closeDb?.();
  }
  process.exit(code);
}
