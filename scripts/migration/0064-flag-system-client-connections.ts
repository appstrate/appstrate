#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0

/**
 * 0064 — connections minted by a platform client no row adopted are flagged for reconnection:
 *
 *   set -a && . ./.env && set +a && \
 *     bun scripts/migration/0064-flag-system-client-connections.ts [--apply]
 *
 * Run after drizzle `0122` has applied and BEFORE the app starts (`pg_dump` first): the platform
 * refuses to boot until it has run (the `0064` entry of `PENDING_DATA_SCRIPTS`,
 * `apps/api/src/lib/boot-guards/pending-data-scripts.ts`). Dry run by default (rolled back);
 * `--apply` commits; a second `--apply` writes nothing. Targets `DATABASE_URL` or
 * `PGLITE_DATA_DIR`, exits 2 with neither (`lib/database-target.ts`).
 *
 * A connection's `client_ref` names the OAuth client that minted it: a client row's UUID, or the
 * URL of the instance's client metadata document. A `SYSTEM_INTEGRATIONS` client id is no longer
 * one: a platform client is used through the row that adopts it. In one transaction, every
 * connection whose `client_ref` is neither a UUID nor a URL gets `needs_reconnection = true`
 * (cause `unrefreshable`). Tokens, `client_ref` and `updated_at` are left alone: reconnecting,
 * once an administrator has adopted the client, pins the connection to the adopting row.
 */

import { parseArgs } from "node:util";
import { sql } from "drizzle-orm";
import { getErrorMessage } from "@appstrate/core/errors";
import { describeDatabaseTarget, exitUnlessDatabaseNamed } from "./lib/database-target.ts";

class DryRunRollback extends Error {}

export interface FlaggedSystemClientConnections {
  /** Connections flagged, with the platform client id they were pinned to. */
  flagged: { id: string; integrationId: string; clientRef: string }[];
}

export async function runFlagSystemClientConnections(options: {
  apply: boolean;
  out: (line: string) => void;
}): Promise<FlaggedSystemClientConnections> {
  const { apply, out } = options;
  // Imported here: `@appstrate/db/client` opens its database on import, after the entry point's guard.
  const { db, toRows } = await import("@appstrate/db/client");
  out(await describeDatabaseTarget());

  const result: FlaggedSystemClientConnections = { flagged: [] };
  try {
    await db.transaction(async (tx) => {
      await tx.execute("SET LOCAL lock_timeout = '5s'");
      await tx.execute("SET LOCAL statement_timeout = '300s'");

      const rows = toRows<{ id: string; integration_id: string; client_ref: string }>(
        await tx.execute(sql`UPDATE integration_connections SET
            needs_reconnection = true,
            needs_reconnection_cause = 'unrefreshable',
            needs_reconnection_at = now()
          WHERE client_ref IS NOT NULL
            AND NOT needs_reconnection
            AND client_ref !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            AND client_ref !~ '^https?://'
          RETURNING id, integration_package_id AS integration_id, client_ref`),
      );
      for (const row of rows) {
        out(`  ${row.id}: ${row.integration_id}, platform client ${row.client_ref}`);
        result.flagged.push({
          id: row.id,
          integrationId: row.integration_id,
          clientRef: row.client_ref,
        });
      }
      out(`connections flagged: ${result.flagged.length}`);
      if (!apply) throw new DryRunRollback();
    });
  } catch (error) {
    if (!(error instanceof DryRunRollback)) throw error;
    out("0064: DRY RUN — rolled back, nothing written. Re-run with --apply to commit.");
    return result;
  }
  out("0064: APPLIED — committed.");
  return result;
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
    out(`0064 — ${apply ? "APPLY" : "DRY RUN"}`);
    await runFlagSystemClientConnections({ apply, out });
    code = 0;
  } catch (error) {
    process.stdout.write(`0064: FAILED, nothing committed — ${getErrorMessage(error)}\n`);
  } finally {
    await closeDb?.();
  }
  process.exit(code);
}
