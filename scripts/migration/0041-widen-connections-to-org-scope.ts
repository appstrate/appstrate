#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0

/**
 * 0041 — existing connections widened to org scope:
 *
 *   set -a && . ./.env && set +a && \
 *     bun scripts/migration/0041-widen-connections-to-org-scope.ts [--apply]
 *
 * Drizzle `0086` left every row space-scoped; this widens the user-owned rows not minted by a space
 * client: `space_id` becomes NULL, `origin_space_id` the space left, shares kept, a label the owner
 * already holds at org scope renamed ` (n)`. Run in the deploy window, after the migrate service and
 * `0044`, the app stopped until `0045` has run: a schedule fire answering `must_choose_connection`
 * in between disables its schedule. `pg_dump` first.
 * Targets `DATABASE_URL` or `PGLITE_DATA_DIR`, exits 2 with neither (`lib/database-target.ts`).
 * One transaction per organization, so the label locks stay bounded; dry run by default (each
 * rolled back), `--apply` commits each. Idempotent.
 *
 * Raw SQL on the schema of drizzle `0125` (beta.74's last entry): `0043` and `0045` import
 * `widenConnections` and `TO_WIDEN` from here.
 */

import { parseArgs } from "node:util";
import { sql, type SQL } from "drizzle-orm";
import type { db as platformDb } from "@appstrate/db/client";
import { dedupeLabel } from "@appstrate/core/dedupe-label";
import { getErrorMessage } from "@appstrate/core/errors";
import { describeDatabaseTarget, exitUnlessDatabaseNamed } from "./lib/database-target.ts";

class DryRunRollback extends Error {}

/** A transaction of the platform's database client. */
export type Tx = Parameters<Parameters<typeof platformDb.transaction>[0]>[0];

/** `connection-label.ts`'s `CONNECTION_LABEL_MAX`: the longest label a connection holds. */
const CONNECTION_LABEL_MAX = 80;

/** User-owned, space-scoped, not minted by a space client. Table-qualified: never alias the table. */
export const TO_WIDEN: SQL = sql`integration_connections.space_id IS NOT NULL
  AND integration_connections.end_user_id IS NULL AND NOT EXISTS (
  SELECT 1 FROM integration_oauth_clients o
  WHERE o.id::text = integration_connections.client_ref AND o.space_id IS NOT NULL)`;

export interface WidenedConnection {
  id: string;
  label: string;
  previousLabel: string;
  /** The space it served, now its `origin_space_id`. */
  previousSpaceId: string;
}

/** `idx_integration_conn_owner_label`'s key; `spaceId` `null` is org scope. */
interface ConnectionLabelKey {
  orgId: string;
  spaceId: string | null;
  integrationId: string;
  ownerId: string;
}

const labelLockKey = (key: ConnectionLabelKey): string =>
  `ic_label:${key.orgId}:${key.spaceId ?? ""}:${key.integrationId}:${key.ownerId}`;

/** Serialise each key's label writes, in lock-key order: no pick between read and write. */
async function lockLabelKeys(tx: Tx, keys: ConnectionLabelKey[]): Promise<void> {
  for (const lockKey of [...new Set(keys.map(labelLockKey))].sort()) {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${lockKey})::bigint)`);
  }
}

/** A space write locks the space before its client, label keys and rows: a space deletion's order. */
async function lockSpacesForKeyShare(tx: Tx, spaceIds: string[]): Promise<void> {
  if (spaceIds.length === 0) return;
  await tx.execute(
    sql`SELECT id FROM spaces WHERE id IN (${sql.join(
      spaceIds.map((id) => sql`${id}`),
      sql`, `,
    )}) ORDER BY id FOR KEY SHARE`,
  );
}

/**
 * `where` over the unaliased `integration_connections`; shares kept, `origin_space_id` the space
 * left, a taken label ` (n)`. Only a user-owned, space-scoped row is widened.
 */
export async function widenConnections(tx: Tx, where: SQL): Promise<WidenedConnection[]> {
  const { toRows } = await import("@appstrate/db/client");
  const widenable = sql`(${where}) AND integration_connections.space_id IS NOT NULL
    AND integration_connections.user_id IS NOT NULL`;
  const sources = toRows<{
    org_id: string;
    space_id: string;
    integration_id: string;
    user_id: string;
  }>(
    await tx.execute(sql`SELECT DISTINCT org_id, space_id, integration_package_id AS integration_id,
      user_id FROM integration_connections WHERE ${widenable}`),
  );
  const keyOf = (row: (typeof sources)[number], spaceId: string | null): ConnectionLabelKey => ({
    orgId: row.org_id,
    spaceId,
    integrationId: row.integration_id,
    ownerId: row.user_id,
  });
  await lockSpacesForKeyShare(tx, [...new Set(sources.map((source) => source.space_id))]);
  await lockLabelKeys(
    tx,
    sources.flatMap((source) => [keyOf(source, source.space_id), keyOf(source, null)]),
  );
  const rows = toRows<{
    id: string;
    org_id: string;
    space_id: string;
    integration_id: string;
    user_id: string;
    label: string;
  }>(
    await tx.execute(sql`SELECT id, org_id, space_id, integration_package_id AS integration_id,
      user_id, label FROM integration_connections WHERE ${widenable} ORDER BY id FOR UPDATE`),
  );

  const taken = new Map<string, string[]>();
  const widened: WidenedConnection[] = [];
  for (const row of rows) {
    const key = keyOf(row, null);
    let labels = taken.get(labelLockKey(key));
    if (!labels) {
      labels = toRows<{ label: string }>(
        await tx.execute(sql`SELECT label FROM integration_connections
          WHERE org_id = ${key.orgId} AND space_id IS NULL
            AND integration_package_id = ${key.integrationId}
            AND coalesce(user_id, end_user_id) = ${key.ownerId}`),
      ).map((r) => r.label);
      taken.set(labelLockKey(key), labels);
    }
    const label = dedupeLabel(row.label, labels, { maxLength: CONNECTION_LABEL_MAX });
    labels.push(label);
    await tx.execute(sql`UPDATE integration_connections
      SET space_id = NULL, origin_space_id = ${row.space_id}, label = ${label}, updated_at = now()
      WHERE id = ${row.id}`);
    widened.push({ id: row.id, label, previousLabel: row.label, previousSpaceId: row.space_id });
  }
  return widened;
}

export async function runWidenConnectionsToOrgScope(options: {
  apply: boolean;
  out: (line: string) => void;
}): Promise<WidenedConnection[]> {
  const { apply, out } = options;
  // Imported here: `@appstrate/db/client` opens its database on import, after the entry point's guard.
  const { db, toRows } = await import("@appstrate/db/client");
  out(await describeDatabaseTarget());

  const perOrg = toRows<{ org_id: string; n: number }>(
    await db.execute(sql`SELECT org_id, count(*)::int AS n FROM integration_connections
      WHERE ${TO_WIDEN} GROUP BY org_id ORDER BY org_id`),
  );
  out(`to widen: ${perOrg.reduce((sum, row) => sum + row.n, 0)}`);

  const widened: WidenedConnection[] = [];
  for (const { org_id: orgId } of perOrg) {
    try {
      await db.transaction(async (tx) => {
        await tx.execute("SET LOCAL lock_timeout = '5s'");
        await tx.execute("SET LOCAL statement_timeout = '300s'");
        const rows = await widenConnections(
          tx,
          sql`integration_connections.org_id = ${orgId} AND (${TO_WIDEN})`,
        );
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
    out("0041: DRY RUN — rolled back, nothing written. Re-run with --apply to commit.");
    return widened;
  }
  const [left] = toRows<{ n: number }>(
    await db.execute(sql`SELECT count(*)::int AS n FROM integration_connections WHERE ${TO_WIDEN}`),
  );
  out(`left to widen: ${left!.n}`);
  if (left!.n !== 0) throw new Error("rows are left to widen");
  out("0041: APPLIED — committed.");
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
    out(`0041 — ${apply ? "APPLY" : "DRY RUN"}`);
    await runWidenConnectionsToOrgScope({ apply, out });
    code = 0;
  } catch (error) {
    process.stdout.write(
      `0041: FAILED — ${getErrorMessage(error)}. The failing organization is rolled back; with --apply, those before it stay committed and a re-run widens what is left.\n`,
    );
  } finally {
    await closeDb?.();
  }
  process.exit(code);
}
