#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0

/**
 * 0071 — the connections members made through a space's own OAuth client, widened to org scope
 * (#2578). Run after this release's migrations (drizzle `0128`), app stopped or not:
 *
 *   set -a && . ./.env && set +a && \
 *     bun scripts/migration/0071-widen-space-client-connections.ts [--apply]
 *
 * Before `0128` a connection took the tier of the client that minted it, so one made through a
 * space's own client served that space only (`space_id` set). Since `0128` a client reaches spaces
 * like a package does, and the client's reach bounds where its connections serve
 * (`services/connection-reach.ts`): a member's connection is org-scoped. This moves the rows `0128`
 * left behind: a member's row (`user_id` set) scoped to the home of the client that minted it, that
 * client reaching nothing beyond its home (what `0128` made of a space client). Each keeps its id,
 * its shares and its label (` (n)` when taken at org scope), records its space as
 * `origin_space_id`, and is audited by the `system` actor as `integration.connection.scope_widened`
 * in the space it left. Where it binds does not change: its client reaches only that space. What
 * changes is that it follows its client when the client's reach is widened.
 *
 * Until it runs nothing breaks: those rows keep serving their space only, whatever their client's
 * reach. End users' rows are never widened. Dry run by default (rolled back); idempotent: a second
 * run finds nothing. One transaction per organization. Targets `DATABASE_URL` or
 * `PGLITE_DATA_DIR`, exits 2 with neither (`lib/database-target.ts`).
 */

import { parseArgs } from "node:util";
import { sql, type SQL } from "drizzle-orm";
import { auditEvents, integrationConnections as c } from "@appstrate/db/schema";
import { getErrorMessage } from "@appstrate/core/errors";
import { describeDatabaseTarget, exitUnlessDatabaseNamed } from "./lib/database-target.ts";
import { widenConnectionsToOrgScope, type WidenedConnection } from "./lib/widen-connections.ts";

class DryRunRollback extends Error {}

/** A member's row scoped to the home of a client reaching nothing beyond it. Never alias the table. */
export const TO_WIDEN: SQL = sql`${c.spaceId} IS NOT NULL AND ${c.userId} IS NOT NULL
  AND EXISTS (SELECT 1 FROM integration_oauth_clients o
    WHERE o.id::text = ${c.clientRef} AND o.home_space_id = ${c.spaceId}
      AND o.personal_spaces = 'none' AND NOT o.all_team_spaces
      AND NOT EXISTS (SELECT 1 FROM integration_oauth_client_spaces s WHERE s.client_id = o.id))`;

export async function runWidenSpaceClientConnections(options: {
  apply: boolean;
  out: (line: string) => void;
}): Promise<WidenedConnection[]> {
  const { apply, out } = options;
  // Imported here: `@appstrate/db/client` opens its database on import, after the entry point's guard.
  const { db, toRows } = await import("@appstrate/db/client");
  out(await describeDatabaseTarget());

  const perOrg = toRows<{ org_id: string; n: number }>(
    await db.execute(sql`SELECT ${c.orgId} AS org_id, count(*)::int AS n FROM ${c}
      WHERE ${TO_WIDEN} GROUP BY ${c.orgId} ORDER BY ${c.orgId}`),
  );
  out(`to widen: ${perOrg.reduce((sum, row) => sum + row.n, 0)}`);

  const widened: WidenedConnection[] = [];
  for (const { org_id: orgId } of perOrg) {
    try {
      await db.transaction(async (tx) => {
        await tx.execute("SET LOCAL lock_timeout = '5s'");
        await tx.execute("SET LOCAL statement_timeout = '300s'");
        const rows = await widenConnectionsToOrgScope(
          tx,
          sql`${c.orgId} = ${orgId} AND (${TO_WIDEN})`,
        );
        for (const row of rows) {
          await tx.insert(auditEvents).values({
            orgId,
            spaceId: row.previousSpaceId,
            actorType: "system",
            action: "integration.connection.scope_widened",
            resourceType: "integration_connection",
            resourceId: row.id,
            before: { spaceId: row.previousSpaceId, label: row.previousLabel },
            after: { originSpaceId: row.previousSpaceId, label: row.label },
          });
        }
        const relabeled = rows.filter((row) => row.label !== row.previousLabel);
        out(`org ${orgId}: widened ${rows.length}, relabeled ${relabeled.length}`);
        for (const row of relabeled) {
          out(
            `  relabel ${row.id}: ${JSON.stringify(row.previousLabel)} → ${JSON.stringify(row.label)}`,
          );
        }
        widened.push(...rows);
        if (!apply) throw new DryRunRollback();
      });
    } catch (error) {
      if (!(error instanceof DryRunRollback)) throw error;
    }
  }
  if (!apply) {
    out("0071: DRY RUN — rolled back, nothing written. Re-run with --apply to commit.");
    return widened;
  }
  const [left] = toRows<{ n: number }>(
    await db.execute(sql`SELECT count(*)::int AS n FROM ${c} WHERE ${TO_WIDEN}`),
  );
  out(`left to widen: ${left!.n}`);
  if (left!.n !== 0) throw new Error("rows are left to widen");
  out("0071: APPLIED — committed.");
  return widened;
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
    out(`0071 — ${apply ? "APPLY" : "DRY RUN"}`);
    await runWidenSpaceClientConnections({ apply, out });
    code = 0;
  } catch (error) {
    process.stdout.write(
      `0071: FAILED — ${getErrorMessage(error)}. The failing organization is rolled back; with --apply, those before it stay committed and a re-run widens what is left.\n`,
    );
  } finally {
    await closeDb?.();
  }
  process.exit(code);
}
