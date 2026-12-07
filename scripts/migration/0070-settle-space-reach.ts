#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0

/**
 * 0070 — settle the rows drizzle `0128` leaves out of the space reach (#2569). Run after `0128` has
 * applied and BEFORE the app starts (`pg_dump` first): the release refuses to boot while any step
 * below has work left (the `0070` entry of `PENDING_DATA_SCRIPTS`,
 * `apps/api/src/lib/boot-guards/pending-data-scripts.ts`). `0128` is one-way: going back to
 * beta.74 means restoring the dump, whether this script ran or not.
 *
 *   set -a && . ./.env && set +a && bun scripts/migration/0070-settle-space-reach.ts [--apply]
 *
 * `0128` maps every offer and every `share_all_spaces` connection to `all_team_spaces = true`, and
 * the team axis leaves no team space chosen one by one. In one transaction:
 * 1. Each explicit placement of an offered organization package in a team space other than its
 *    home becomes an offer row (`placed_by_offer = true`, `shared_by` NULL; `enabled`, settings and
 *    schedules kept). A system package keeps its explicit rows (the release's `offerOnlyRow`).
 * 2. Beta.74 copied `share_all_spaces` into one share row per team space, and a share made before
 *    the flag cannot be told apart from a copied one (same table, `ON CONFLICT DO NOTHING`): every
 *    team-space share of such a connection is deleted. The axis still serves those spaces.
 * Steps 1 and 2 change no answer; each subject is audited by the `system` actor as the release's
 * `package.access_changed` / `integration.connection.access_changed`, `after.reason:
 * upgrade_axis_covers_team_spaces`, `before.spaceIds` the spaces it no longer chooses.
 * Beta.74 wrote every system-package row with `placed_by_offer = false` and kept a personal-space
 * row when an offer was withdrawn (or when it predates the offer-only rule), so such a row cannot be
 * told apart from a leftover. The release reads a personal-space row of a system integration that
 * is not active by default as an offer row:
 * 3. For each (organization, integration) with such a row switched on and no offer, write the offer
 *    `{ all_personal_spaces: true, all_team_spaces: false }` (`offered_by` NULL, the default
 *    `applyFirstPublishDefaultAccess` writes), so nobody loses the integration and every other
 *    personal space of the organization gets it. Audited by the `system` actor as
 *    `package.access_changed`, `after.reason: upgrade_kept_personal_rows`, `spaceIds: []` (a system
 *    package names no space). An existing offer is left as it is: until the release has served,
 *    every offer came from `0128` and reaches every personal space.
 * 4. Delete the unflagged rows no offer reaches: each is switched off, and so is the integration
 *    with no row, so no answer changes; a member's client choice stored on one is lost with it.
 * 5. Flag `placed_by_offer` on the other unflagged rows.
 * Dry run by default (rolled back); `--apply` commits and exits 1 unless nothing is left; a second
 * `--apply` writes nothing. Targets `DATABASE_URL` or `PGLITE_DATA_DIR`, exits 2 with neither
 * (`lib/database-target.ts`).
 */

import { parseArgs } from "node:util";
import { sql } from "drizzle-orm";
import { getErrorMessage } from "@appstrate/core/errors";
import { PLATFORM_META_KEY } from "@appstrate/core/integration";
import { describeDatabaseTarget, exitUnlessDatabaseNamed } from "./lib/database-target.ts";

class DryRunRollback extends Error {}

// The three predicates are the `0070` entry of `PENDING_DATA_SCRIPTS`, verbatim.

/** Step 1's rows over `space_packages sp`, `packages p`, `spaces s`. */
const AXIS_TEAM_PLACEMENT = sql`(NOT sp.placed_by_offer AND s.owner_user_id IS NULL
  AND p.home_space_id IS DISTINCT FROM s.id AND p.source <> 'system'
  AND EXISTS (SELECT 1 FROM org_package_offers o
    WHERE o.org_id = s.org_id AND o.package_id = p.id AND o.all_team_spaces))`;

/** Step 2's rows over `integration_connection_shares sh`, `integration_connections c`, `spaces s`. */
const AXIS_CONNECTION_SHARE = sql`(c.all_team_spaces AND s.owner_user_id IS NULL)`;

/** Steps 3–5's rows over `space_packages sp`, `packages p`, `spaces s`. */
const UNFLAGGED = sql`(NOT sp.placed_by_offer AND p.source = 'system' AND p.type = 'integration'
  AND s.owner_user_id IS NOT NULL AND p.home_space_id IS DISTINCT FROM s.id
  AND jsonb_typeof(p.draft_manifest -> '_meta' -> ${PLATFORM_META_KEY}::text) IS DISTINCT FROM 'object')`;

const PERSONAL_OFFER = sql`EXISTS (SELECT 1 FROM org_package_offers o
  WHERE o.org_id = s.org_id AND o.package_id = p.id AND o.all_personal_spaces)`;

const AXIS_REASON = "upgrade_axis_covers_team_spaces";

type Row = { space_id: string; package_id: string };
type Subject = { orgId: string; subjectId: string; spaceIds: string[] };

export interface SettleSpaceReach {
  placements: Subject[];
  shares: Subject[];
  offered: { orgId: string; packageId: string }[];
  deleted: Row[];
  flagged: Row[];
}

const byPackageThenSpace = (a: Row, b: Row) =>
  `${a.package_id} ${a.space_id}`.localeCompare(`${b.package_id} ${b.space_id}`);

export async function runSettleSpaceReach(options: {
  apply: boolean;
  out: (line: string) => void;
}): Promise<SettleSpaceReach> {
  const { apply, out } = options;
  // Imported here: `@appstrate/db/client` opens its database on import, after the entry guard.
  const { db, toRows } = await import("@appstrate/db/client");
  out(await describeDatabaseTarget());
  const subjects = (result: unknown) =>
    toRows<{ org_id: string; subject_id: string; space_ids: string[] }>(result).map((row) => ({
      orgId: row.org_id,
      subjectId: row.subject_id,
      spaceIds: row.space_ids,
    }));

  const result: SettleSpaceReach = {
    placements: [],
    shares: [],
    offered: [],
    deleted: [],
    flagged: [],
  };
  try {
    await db.transaction(async (tx) => {
      await tx.execute("SET LOCAL lock_timeout = '5s'");
      await tx.execute("SET LOCAL statement_timeout = '300s'");

      result.placements = subjects(
        await tx.execute(sql`WITH converted AS (
            UPDATE space_packages sp
            SET placed_by_offer = true, shared_by = NULL, updated_at = now()
            FROM packages p, spaces s
            WHERE p.id = sp.package_id AND s.id = sp.space_id AND ${AXIS_TEAM_PLACEMENT}
            RETURNING s.org_id, sp.package_id, sp.space_id
          ), grouped AS (
            SELECT c.org_id, c.package_id AS subject_id, o.all_personal_spaces,
              jsonb_agg(c.space_id ORDER BY c.space_id) AS space_ids
            FROM converted c
            JOIN org_package_offers o ON o.org_id = c.org_id AND o.package_id = c.package_id
            GROUP BY c.org_id, c.package_id, o.all_personal_spaces
          ), audited AS (
            INSERT INTO audit_events (org_id, actor_type, action, resource_type, resource_id, before, after)
            SELECT org_id, 'system', 'package.access_changed', 'package', subject_id,
              jsonb_build_object('allPersonalSpaces', all_personal_spaces, 'allTeamSpaces', true,
                'spaceIds', space_ids),
              jsonb_build_object('allPersonalSpaces', all_personal_spaces, 'allTeamSpaces', true,
                'spaceIds', '[]'::jsonb, 'reason', ${AXIS_REASON}::text)
            FROM grouped
          )
          SELECT org_id, subject_id, space_ids FROM grouped ORDER BY org_id, subject_id`),
      );
      for (const p of result.placements) {
        out(
          `  ${p.subjectId} in ${p.orgId}: ${p.spaceIds.length} team placement(s) become offer rows: ${p.spaceIds.join(", ")}`,
        );
      }

      result.shares = subjects(
        await tx.execute(sql`WITH deleted AS (
            DELETE FROM integration_connection_shares sh
            USING integration_connections c, spaces s
            WHERE c.id = sh.connection_id AND s.id = sh.space_id AND ${AXIS_CONNECTION_SHARE}
            RETURNING sh.org_id, sh.connection_id, sh.space_id
          ), grouped AS (
            SELECT org_id, connection_id AS subject_id,
              jsonb_agg(space_id ORDER BY space_id) AS space_ids
            FROM deleted GROUP BY org_id, connection_id
          ), audited AS (
            INSERT INTO audit_events (org_id, actor_type, action, resource_type, resource_id, before, after)
            SELECT org_id, 'system', 'integration.connection.access_changed',
              'integration_connection', subject_id,
              jsonb_build_object('allTeamSpaces', true, 'spaceIds', space_ids),
              jsonb_build_object('allTeamSpaces', true, 'spaceIds', '[]'::jsonb,
                'leftSpaceIds', '[]'::jsonb, 'enteredSpaceIds', '[]'::jsonb,
                'reason', ${AXIS_REASON}::text)
            FROM grouped
          )
          SELECT org_id, subject_id, space_ids FROM grouped ORDER BY org_id, subject_id`),
      );
      for (const c of result.shares) {
        out(
          `  connection ${c.subjectId} in ${c.orgId}: ${c.spaceIds.length} team share(s) deleted, all_team_spaces serves them`,
        );
      }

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
            SELECT org_id, 'system', 'package.access_changed', 'package', package_id,
              jsonb_build_object('allPersonalSpaces', false, 'allTeamSpaces', false, 'spaceIds', '[]'::jsonb),
              jsonb_build_object('allPersonalSpaces', true, 'allTeamSpaces', false, 'spaceIds', '[]'::jsonb,
                'reason', 'upgrade_kept_personal_rows')
            FROM offered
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

      const count = (subjects: Subject[]) => subjects.reduce((n, s) => n + s.spaceIds.length, 0);
      out(
        `team placements made offer rows: ${count(result.placements)}, connection shares deleted: ${count(result.shares)}, offers written: ${result.offered.length}, rows deleted: ${result.deleted.length}, rows flagged: ${result.flagged.length}`,
      );
      if (!apply) throw new DryRunRollback();
    });
  } catch (error) {
    if (!(error instanceof DryRunRollback)) throw error;
    out("0070: DRY RUN — rolled back, nothing written. Re-run with --apply to commit.");
    return result;
  }
  const [left] = toRows<{ n: number }>(
    await db.execute(sql`SELECT ((SELECT count(*) FROM space_packages sp
        JOIN packages p ON p.id = sp.package_id JOIN spaces s ON s.id = sp.space_id
        WHERE ${AXIS_TEAM_PLACEMENT})
      + (SELECT count(*) FROM space_packages sp
        JOIN packages p ON p.id = sp.package_id JOIN spaces s ON s.id = sp.space_id
        WHERE ${UNFLAGGED})
      + (SELECT count(*) FROM integration_connection_shares sh
        JOIN integration_connections c ON c.id = sh.connection_id JOIN spaces s ON s.id = sh.space_id
        WHERE ${AXIS_CONNECTION_SHARE}))::int AS n`),
  );
  out(`rows left: ${left!.n}`);
  if (left!.n !== 0) throw new Error("rows are left");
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
    await runSettleSpaceReach({ apply, out });
    code = 0;
  } catch (error) {
    process.stdout.write(`0070: FAILED — ${getErrorMessage(error)}\n`);
  } finally {
    await closeDb?.();
  }
  process.exit(code);
}
