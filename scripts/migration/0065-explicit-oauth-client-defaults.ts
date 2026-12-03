#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0

/**
 * 0065 — every OAuth client default becomes explicit:
 *
 *   set -a && . ./.env && set +a && \
 *     bun scripts/migration/0065-explicit-oauth-client-defaults.ts [--apply]
 *
 * Run once, at the release (the same window as the boot guard), after drizzle `0123` has applied and BEFORE the app starts (`pg_dump` first): the platform
 * refuses to boot until it has run (the `0065` entry of `PENDING_DATA_SCRIPTS`,
 * `apps/api/src/lib/boot-guards/pending-data-scripts.ts`). Dry run by default (rolled back);
 * `--apply` commits; a second `--apply` writes nothing. Targets `DATABASE_URL` or
 * `PGLITE_DATA_DIR`, exits 2 with neither (`lib/database-target.ts`).
 *
 * Until now a default was a flag on a client row, with an implicit fallback to the oldest manual
 * client when none was flagged. The release reads the org default from the flag alone and a
 * space's default from `integration_space_default_clients`; the defaults the old rules produced
 * are written down, in one transaction:
 *
 *   a. every flagged space row becomes a space choice;
 *   b. a space with manual clients of its own, none flagged, whose org flags none for that auth,
 *      and has no choice row yet chooses its oldest one (the old fallback);
 *   c. an org tier (org, integration, auth) with manual clients and none flagged flags its oldest;
 *   d. every space row's flag is cleared (the flag now means the org default).
 *
 * It acts only while the boot guard would refuse (flagged space rows, or an org tier with manual
 * clients and none flagged): a re-run after the release, when a space may legitimately hold own
 * clients with no choice, writes nothing.
 *
 * An auto-provisioned client is never a default and is left alone.
 */

import { parseArgs } from "node:util";
import { sql } from "drizzle-orm";
import { getErrorMessage } from "@appstrate/core/errors";
import { describeDatabaseTarget, exitUnlessDatabaseNamed } from "./lib/database-target.ts";

class DryRunRollback extends Error {}

interface DefaultRow {
  integrationId: string;
  authKey: string;
  clientId: string;
  spaceId: string | null;
}

export interface ExplicitClientDefaults {
  /** Step a: space choices written from flagged space rows. */
  flaggedSpaceChoices: DefaultRow[];
  /** Step b: space choices written from the old oldest-client fallback. */
  fallbackSpaceChoices: DefaultRow[];
  /** Step c: org clients flagged as their tier's default. */
  orgDefaultsFlagged: DefaultRow[];
  /** Step d: space rows whose flag was cleared. */
  spaceFlagsCleared: number;
}

type Raw = { integration_id: string; auth_key: string; client_id: string; space_id: string | null };

const toDefaultRow = (r: Raw): DefaultRow => ({
  integrationId: r.integration_id,
  authKey: r.auth_key,
  clientId: r.client_id,
  spaceId: r.space_id,
});

export async function runExplicitOAuthClientDefaults(options: {
  apply: boolean;
  out: (line: string) => void;
}): Promise<ExplicitClientDefaults> {
  const { apply, out } = options;
  // Imported here: `@appstrate/db/client` opens its database on import, after the entry point's guard.
  const { db, toRows } = await import("@appstrate/db/client");
  // The boot guard's own predicate: the script acts only while the guard would refuse.
  const { EXPLICIT_CLIENT_DEFAULTS_PENDING } =
    await import("../../apps/api/src/lib/boot-guards/pending-data-scripts.ts");
  out(await describeDatabaseTarget());

  const result: ExplicitClientDefaults = {
    flaggedSpaceChoices: [],
    fallbackSpaceChoices: [],
    orgDefaultsFlagged: [],
    spaceFlagsCleared: 0,
  };
  let nothingPending = false;
  try {
    await db.transaction(async (tx) => {
      await tx.execute("SET LOCAL lock_timeout = '5s'");
      await tx.execute("SET LOCAL statement_timeout = '300s'");

      const pending =
        toRows<{ pending: number }>(await tx.execute(EXPLICIT_CLIENT_DEFAULTS_PENDING))[0]
          ?.pending ?? 0;
      if (pending === 0) {
        nothingPending = true;
        return;
      }

      const flaggedSpace = toRows<Raw>(
        await tx.execute(sql`INSERT INTO integration_space_default_clients
            (org_id, space_id, integration_package_id, auth_key, client_id)
          SELECT org_id, space_id, integration_package_id, auth_key, id
          FROM integration_oauth_clients
          WHERE space_id IS NOT NULL AND is_default
          ON CONFLICT DO NOTHING
          RETURNING integration_package_id AS integration_id, auth_key, client_id, space_id`),
      );
      result.flaggedSpaceChoices = flaggedSpace.map(toDefaultRow);
      for (const row of result.flaggedSpaceChoices) {
        out(
          `  ${row.spaceId}: ${row.integrationId} ${row.authKey} → flagged client ${row.clientId}`,
        );
      }

      const fallback = toRows<Raw>(
        await tx.execute(sql`INSERT INTO integration_space_default_clients
            (org_id, space_id, integration_package_id, auth_key, client_id)
          SELECT DISTINCT ON (c.space_id, c.integration_package_id, c.auth_key)
            c.org_id, c.space_id, c.integration_package_id, c.auth_key, c.id
          FROM integration_oauth_clients c
          WHERE c.space_id IS NOT NULL
            AND NOT c.auto_provisioned
            AND NOT EXISTS (SELECT 1 FROM integration_oauth_clients f
              WHERE f.space_id = c.space_id
                AND f.integration_package_id = c.integration_package_id
                AND f.auth_key = c.auth_key
                AND f.is_default)
            AND NOT EXISTS (SELECT 1 FROM integration_oauth_clients o
              WHERE o.org_id = c.org_id AND o.space_id IS NULL
                AND o.integration_package_id = c.integration_package_id
                AND o.auth_key = c.auth_key
                AND o.is_default)
          ORDER BY c.space_id, c.integration_package_id, c.auth_key, c.created_at, c.id
          ON CONFLICT DO NOTHING
          RETURNING integration_package_id AS integration_id, auth_key, client_id, space_id`),
      );
      result.fallbackSpaceChoices = fallback.map(toDefaultRow);
      for (const row of result.fallbackSpaceChoices) {
        out(
          `  ${row.spaceId}: ${row.integrationId} ${row.authKey} → oldest client ${row.clientId}`,
        );
      }

      const flaggedOrg = toRows<Raw>(
        await tx.execute(sql`UPDATE integration_oauth_clients SET is_default = true
          WHERE id IN (
            SELECT DISTINCT ON (g.org_id, g.integration_package_id, g.auth_key) g.id
            FROM integration_oauth_clients g
            WHERE g.space_id IS NULL
              AND NOT g.auto_provisioned
              AND NOT EXISTS (SELECT 1 FROM integration_oauth_clients f
                WHERE f.org_id = g.org_id AND f.space_id IS NULL
                  AND f.integration_package_id = g.integration_package_id
                  AND f.auth_key = g.auth_key
                  AND f.is_default)
            ORDER BY g.org_id, g.integration_package_id, g.auth_key, g.created_at, g.id)
          RETURNING integration_package_id AS integration_id, auth_key, id AS client_id,
            space_id`),
      );
      result.orgDefaultsFlagged = flaggedOrg.map(toDefaultRow);
      for (const row of result.orgDefaultsFlagged) {
        out(`  org: ${row.integrationId} ${row.authKey} → oldest client ${row.clientId}`);
      }

      const cleared = toRows<{ id: string }>(
        await tx.execute(
          sql`UPDATE integration_oauth_clients SET is_default = false
            WHERE space_id IS NOT NULL AND is_default
            RETURNING id`,
        ),
      );
      result.spaceFlagsCleared = cleared.length;

      out(`space choices from flags: ${result.flaggedSpaceChoices.length}`);
      out(`space choices from the oldest-client fallback: ${result.fallbackSpaceChoices.length}`);
      out(`org defaults flagged: ${result.orgDefaultsFlagged.length}`);
      out(`space flags cleared: ${result.spaceFlagsCleared}`);
      if (!apply) throw new DryRunRollback();
    });
  } catch (error) {
    if (!(error instanceof DryRunRollback)) throw error;
    out("0065: DRY RUN — rolled back, nothing written. Re-run with --apply to commit.");
    return result;
  }
  if (nothingPending) {
    out("0065: nothing pending (the release already runs on explicit defaults) — nothing written.");
    return result;
  }
  out("0065: APPLIED — committed.");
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
    out(`0065 — ${apply ? "APPLY" : "DRY RUN"}`);
    await runExplicitOAuthClientDefaults({ apply, out });
    code = 0;
  } catch (error) {
    process.stdout.write(`0065: FAILED, nothing committed — ${getErrorMessage(error)}\n`);
  } finally {
    await closeDb?.();
  }
  process.exit(code);
}
