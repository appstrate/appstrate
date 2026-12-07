#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0

/**
 * 0070 — the personal-space rows of system integrations stand on an offer (#2569). Run after drizzle
 * `0128` has applied and BEFORE the app starts (`pg_dump` first): the release refuses to boot while
 * one is unflagged (the `0070` entry of `PENDING_DATA_SCRIPTS`,
 * `apps/api/src/lib/boot-guards/pending-data-scripts.ts`).
 *
 *   set -a && . ./.env && set +a && bun scripts/migration/0070-offer-personal-system-rows.ts [--apply]
 *
 * Beta.74 wrote every system-package row with `placed_by_offer = false` and kept a personal-space
 * row when an offer was withdrawn (or when it predates the offer-only rule), so such a row cannot be
 * told apart from a leftover. The release reads a personal-space row of a system integration that
 * is not active by default as an offer row. In one transaction:
 * 1. For each (organization, integration) with such a row switched on and no offer, write the offer
 *    `{ all_personal_spaces: true, all_team_spaces: false }` (`offered_by` NULL, the default
 *    `applyFirstPublishDefaultAccess` writes), so nobody loses the integration and every other
 *    personal space of the organization gets it. Audited by the `system` actor as
 *    `package.access_changed`, `after.reason: upgrade_kept_personal_rows`, `spaceIds` the team
 *    spaces placing it explicitly. An existing offer is left as it is: until the release has
 *    served, every offer came from `0128` and reaches every personal space.
 * 2. Delete the unflagged rows no offer reaches: each is switched off, and so is the integration
 *    with no row, so no answer changes.
 * 3. Flag `placed_by_offer` on the other unflagged rows.
 * Dry run by default (rolled back); `--apply` commits and exits 1 unless no unflagged row is left;
 * a second `--apply` writes nothing. Targets `DATABASE_URL` or `PGLITE_DATA_DIR`, exits 2 with
 * neither (`lib/database-target.ts`).
 */

import { parseArgs } from "node:util";
import { sql } from "drizzle-orm";
import { getErrorMessage } from "@appstrate/core/errors";
import { PLATFORM_META_KEY } from "@appstrate/core/integration";
import { describeDatabaseTarget, exitUnlessDatabaseNamed } from "./lib/database-target.ts";

class DryRunRollback extends Error {}

/** The `0070` entry of `PENDING_DATA_SCRIPTS`, verbatim, over `space_packages sp`, `packages p`, `spaces s`. */
const UNFLAGGED = sql`(NOT sp.placed_by_offer AND p.source = 'system' AND p.type = 'integration'
  AND s.owner_user_id IS NOT NULL AND p.home_space_id IS DISTINCT FROM s.id
  AND jsonb_typeof(p.draft_manifest -> '_meta' -> ${PLATFORM_META_KEY}::text) IS DISTINCT FROM 'object')`;

const PERSONAL_OFFER = sql`EXISTS (SELECT 1 FROM org_package_offers o
  WHERE o.org_id = s.org_id AND o.package_id = p.id AND o.all_personal_spaces)`;

type Row = { space_id: string; package_id: string };

export interface OfferPersonalSystemRows {
  offered: { orgId: string; packageId: string }[];
  deleted: Row[];
  flagged: Row[];
}

const byPackageThenSpace = (a: Row, b: Row) =>
  `${a.package_id} ${a.space_id}`.localeCompare(`${b.package_id} ${b.space_id}`);

export async function runOfferPersonalSystemRows(options: {
  apply: boolean;
  out: (line: string) => void;
}): Promise<OfferPersonalSystemRows> {
  const { apply, out } = options;
  // Imported here: `@appstrate/db/client` opens its database on import, after the entry guard.
  const { db, toRows } = await import("@appstrate/db/client");
  out(await describeDatabaseTarget());

  const result: OfferPersonalSystemRows = { offered: [], deleted: [], flagged: [] };
  try {
    await db.transaction(async (tx) => {
      await tx.execute("SET LOCAL lock_timeout = '5s'");
      await tx.execute("SET LOCAL statement_timeout = '300s'");

      result.offered = toRows<{ org_id: string; package_id: string }>(
        await tx.execute(sql`WITH offered AS (
            INSERT INTO org_package_offers (org_id, package_id, all_personal_spaces, all_team_spaces)
            SELECT DISTINCT s.org_id, p.id, true, false
            FROM space_packages sp
            JOIN packages p ON p.id = sp.package_id
            JOIN spaces s ON s.id = sp.space_id
            WHERE ${UNFLAGGED} AND sp.enabled
              AND NOT EXISTS (SELECT 1 FROM org_package_offers o
                WHERE o.org_id = s.org_id AND o.package_id = p.id)
            RETURNING org_id, package_id
          ), audited AS (
            INSERT INTO audit_events (org_id, actor_type, action, resource_type, resource_id, before, after)
            SELECT o.org_id, 'system', 'package.access_changed', 'package', o.package_id,
              jsonb_build_object('allPersonalSpaces', false, 'allTeamSpaces', false, 'spaceIds', t.ids),
              jsonb_build_object('allPersonalSpaces', true, 'allTeamSpaces', false, 'spaceIds', t.ids,
                'reason', 'upgrade_kept_personal_rows')
            FROM offered o
            CROSS JOIN LATERAL (
              SELECT coalesce(jsonb_agg(sp.space_id ORDER BY sp.space_id), '[]'::jsonb) AS ids
              FROM space_packages sp JOIN spaces s ON s.id = sp.space_id
              WHERE sp.package_id = o.package_id AND s.org_id = o.org_id
                AND s.owner_user_id IS NULL AND NOT sp.placed_by_offer
            ) t
          )
          SELECT org_id, package_id FROM offered ORDER BY org_id, package_id`),
      ).map((row) => ({ orgId: row.org_id, packageId: row.package_id }));
      for (const offer of result.offered) {
        out(`  ${offer.packageId} in ${offer.orgId}: offered to every personal space`);
      }

      result.deleted = toRows<Row>(
        await tx.execute(sql`DELETE FROM space_packages sp USING packages p, spaces s
          WHERE p.id = sp.package_id AND s.id = sp.space_id
            AND ${UNFLAGGED} AND NOT sp.enabled AND NOT ${PERSONAL_OFFER}
          RETURNING sp.space_id, sp.package_id`),
      ).sort(byPackageThenSpace);
      for (const row of result.deleted) {
        out(
          `  ${row.package_id} in ${row.space_id}: switched off, no offer reaches it, row deleted`,
        );
      }

      result.flagged = toRows<Row>(
        await tx.execute(sql`UPDATE space_packages sp SET placed_by_offer = true
          FROM packages p, spaces s
          WHERE p.id = sp.package_id AND s.id = sp.space_id AND ${UNFLAGGED} AND ${PERSONAL_OFFER}
          RETURNING sp.space_id, sp.package_id`),
      ).sort(byPackageThenSpace);
      for (const row of result.flagged) {
        out(`  ${row.package_id} in ${row.space_id}: placed_by_offer false → true`);
      }

      out(
        `offers written: ${result.offered.length}, rows deleted: ${result.deleted.length}, rows flagged: ${result.flagged.length}`,
      );
      if (!apply) throw new DryRunRollback();
    });
  } catch (error) {
    if (!(error instanceof DryRunRollback)) throw error;
    out("0070: DRY RUN — rolled back, nothing written. Re-run with --apply to commit.");
    return result;
  }
  const [left] = toRows<{ n: number }>(
    await db.execute(sql`SELECT count(*)::int AS n FROM space_packages sp
      JOIN packages p ON p.id = sp.package_id JOIN spaces s ON s.id = sp.space_id
      WHERE ${UNFLAGGED}`),
  );
  out(`unflagged rows left: ${left!.n}`);
  if (left!.n !== 0) throw new Error("unflagged rows are left");
  out("0070: APPLIED — committed.");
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
    out(`0070 — ${apply ? "APPLY" : "DRY RUN"}`);
    await runOfferPersonalSystemRows({ apply, out });
    code = 0;
  } catch (error) {
    process.stdout.write(`0070: FAILED — ${getErrorMessage(error)}\n`);
  } finally {
    await closeDb?.();
  }
  process.exit(code);
}
