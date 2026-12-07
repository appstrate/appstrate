#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0

/**
 * 0069 — prepare the data for the offer reach (#2569). Run with this release's image (or checkout),
 * app stopped, `pg_dump` taken, against a database still at drizzle `0125` (beta.74's last), BEFORE
 * the migrations: `0128` refuses to apply while an `available` offer or an unflagged
 * system-integration row in a personal space remains, and a refused boot leaves the database at
 * `0125`. A staging that already refused at `0128`: run this, then restart.
 *
 *   set -a && . ./.env && set +a && bun scripts/migration/0069-prepare-offer-reach.ts [--apply]
 *
 * Dry run by default; a second `--apply`, or a run past `0128`, writes nothing. One transaction:
 * 1. In personal spaces, delete the system-package rows no offer of the organization reaches
 *    (beta.74 left them when an offer was withdrawn), disabling the schedules armed on them as
 *    `withdrawPlacements` does (`package_removed`). Each deleted row is audited by the `system`
 *    actor as `package.unshared`, `after: { spaceId, reason: offer_reach, disabledScheduleIds? }`.
 * 2. Flag `placed_by_offer` on the unflagged system-package rows the release counts as offer rows
 *    (a personal space, outside the package's home, not active by default). No decision changes.
 * 3. For each `available` offer, write a switched-off row (`enabled = false`) in every space of
 *    the organization where beta.74 ran the package off with no row, then turn the offer
 *    `on_by_default` so `0128` changes no space's answer. Audited by the `system` actor as
 *    `package.offer_mode_changed` (beta.74's name, on purpose: the release renames it) with
 *    `after.reason: offer_reach` and `after.switchedOffSpaceIds`.
 * "Active by default" is `ACTIVE_BY_DEFAULT`.
 */

import { parseArgs } from "node:util";
import { sql } from "drizzle-orm";
import { getErrorMessage } from "@appstrate/core/errors";
import { PLATFORM_META_KEY } from "@appstrate/core/integration";
import { describeDatabaseTarget, exitUnlessDatabaseNamed } from "./lib/database-target.ts";

class DryRunRollback extends Error {}

/** `isActiveByDefault` (`services/package-activation.ts`), identical in beta.74 and the release. */
const ACTIVE_BY_DEFAULT = sql`(p.source = 'system' AND (p.type <> 'integration'
  OR jsonb_typeof(p.draft_manifest -> '_meta' -> ${PLATFORM_META_KEY}::text) IS NOT DISTINCT FROM 'object'))`;

/** The release's `placed_by_offer` (`offerOnlyRow`, `services/space-packages.ts`) for `p` in `s`. */
const PLACED_BY_OFFER = sql`(p.home_space_id IS DISTINCT FROM s.id AND (p.source IS DISTINCT FROM 'system'
  OR (s.owner_user_id IS NOT NULL AND NOT ${ACTIVE_BY_DEFAULT})))`;

/** A personal-space row of a system package that no offer of its organization reaches (`0128` maps every offer to all personal spaces). */
const UNREACHED = sql`(p.source = 'system' AND s.owner_user_id IS NOT NULL
  AND p.home_space_id IS DISTINCT FROM s.id AND NOT ${ACTIVE_BY_DEFAULT}
  AND NOT EXISTS (SELECT 1 FROM org_package_offers o WHERE o.org_id = s.org_id AND o.package_id = p.id))`;

async function runPrepareOfferReach(options: {
  apply: boolean;
  out: (line: string) => void;
}): Promise<void> {
  const { apply, out } = options;
  let noop = false;
  // Imported here: `@appstrate/db/client` opens its database on import, after the entry guard.
  const { db, toRows } = await import("@appstrate/db/client");
  out(await describeDatabaseTarget());

  try {
    await db.transaction(async (tx) => {
      await tx.execute("SET LOCAL lock_timeout = '5s'");
      await tx.execute("SET LOCAL statement_timeout = '300s'");

      const [schema] = toRows<{ has_mode: boolean }>(
        await tx.execute(sql`SELECT EXISTS (SELECT 1 FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = 'org_package_offers'
            AND column_name = 'mode') AS has_mode`),
      );
      if (!schema!.has_mode) {
        noop = true;
        return;
      }

      // Schedules first, while the rows are still there.
      const disabled = toRows<{ id: string; space_id: string; package_id: string }>(
        await tx.execute(sql`UPDATE package_schedules ps
          SET enabled = false, disabled_reason = 'package_removed', next_run_at = NULL,
            updated_at = greatest(clock_timestamp(),
              date_trunc('milliseconds', ps.updated_at) + interval '1 millisecond')
          FROM space_packages sp, packages p, spaces s
          WHERE sp.space_id = ps.space_id AND sp.package_id = ps.package_id
            AND p.id = sp.package_id AND s.id = sp.space_id
            AND ps.enabled AND ${UNREACHED}
          RETURNING ps.id, ps.space_id, ps.package_id`),
      );
      const deleted = toRows<{ org_id: string; space_id: string; package_id: string }>(
        await tx.execute(sql`DELETE FROM space_packages sp
          USING packages p, spaces s
          WHERE p.id = sp.package_id AND s.id = sp.space_id AND ${UNREACHED}
          RETURNING s.org_id, sp.space_id, sp.package_id`),
      );
      deleted.sort((a, b) =>
        `${a.package_id} ${a.space_id}`.localeCompare(`${b.package_id} ${b.space_id}`),
      );
      for (const row of deleted) {
        const schedules = disabled
          .filter((d) => d.space_id === row.space_id && d.package_id === row.package_id)
          .map((d) => d.id)
          .sort();
        // As `withdrawPlacements` is audited: `package.unshared`, the schedules it disabled named.
        await tx.execute(sql`INSERT INTO audit_events
            (org_id, space_id, actor_type, action, resource_type, resource_id, after)
          VALUES (${row.org_id}, ${row.space_id}, 'system', 'package.unshared', 'package',
            ${row.package_id}, ${JSON.stringify({
              spaceId: row.space_id,
              reason: "offer_reach",
              ...(schedules.length > 0 ? { disabledScheduleIds: schedules } : {}),
            })}::jsonb)`);
        out(
          `  ${row.package_id} in ${row.space_id}: no offer reaches it, row deleted${schedules.length > 0 ? `, schedule(s) disabled: ${schedules.join(", ")}` : ""}`,
        );
      }

      // Beta.74 wrote `false` for every system package row; the release's rule differs only there.
      const flagged = toRows<{ space_id: string; package_id: string }>(
        await tx.execute(sql`UPDATE space_packages sp SET placed_by_offer = true
          FROM packages p, spaces s
          WHERE p.id = sp.package_id AND s.id = sp.space_id
            AND NOT sp.placed_by_offer AND p.source = 'system' AND ${PLACED_BY_OFFER}
          RETURNING sp.space_id, sp.package_id`),
      );
      flagged.sort((a, b) =>
        `${a.package_id} ${a.space_id}`.localeCompare(`${b.package_id} ${b.space_id}`),
      );
      for (const row of flagged) {
        out(`  ${row.package_id} in ${row.space_id}: placed_by_offer false → true`);
      }

      const written = toRows<{ org_id: string; package_id: string; space_id: string }>(
        await tx.execute(sql`WITH written AS (
            INSERT INTO space_packages (space_id, package_id, enabled, placed_by_offer)
            SELECT s.id, p.id, false, ${PLACED_BY_OFFER}
            FROM org_package_offers o
            JOIN packages p ON p.id = o.package_id
            JOIN spaces s ON s.org_id = o.org_id
            WHERE o.mode = 'available'
              AND NOT ${ACTIVE_BY_DEFAULT}
              AND NOT EXISTS (SELECT 1 FROM space_packages sp
                WHERE sp.space_id = s.id AND sp.package_id = p.id)
            RETURNING space_id, package_id
          )
          SELECT s.org_id, w.package_id, w.space_id
          FROM written w JOIN spaces s ON s.id = w.space_id
          ORDER BY s.org_id, w.package_id, w.space_id`),
      );

      const turned = toRows<{ org_id: string; package_id: string }>(
        await tx.execute(sql`UPDATE org_package_offers SET mode = 'on_by_default'
          WHERE mode = 'available'
          RETURNING org_id, package_id`),
      );
      turned.sort((a, b) =>
        `${a.org_id} ${a.package_id}`.localeCompare(`${b.org_id} ${b.package_id}`),
      );
      for (const offer of turned) {
        const spaceIds = written
          .filter((w) => w.org_id === offer.org_id && w.package_id === offer.package_id)
          .map((w) => w.space_id);
        await tx.execute(sql`INSERT INTO audit_events
            (org_id, actor_type, action, resource_type, resource_id, before, after)
          VALUES (${offer.org_id}, 'system', 'package.offer_mode_changed', 'package',
            ${offer.package_id}, jsonb_build_object('mode', 'available'),
            jsonb_build_object('orgId', ${offer.org_id}::text, 'mode', 'on_by_default',
              'reason', 'offer_reach', 'switchedOffSpaceIds', ${JSON.stringify(spaceIds)}::jsonb))`);
        out(
          `  ${offer.package_id} in ${offer.org_id}: available → on_by_default, switched off in ${spaceIds.length} space(s)${spaceIds.length > 0 ? `: ${spaceIds.join(", ")}` : ""}`,
        );
      }

      out(
        `rows deleted (no offer): ${deleted.length}, schedules disabled: ${disabled.length}, rows flagged placed_by_offer: ${flagged.length}, offers turned on_by_default: ${turned.length}, switched-off rows written: ${written.length}`,
      );
      if (!apply) throw new DryRunRollback();
    });
  } catch (error) {
    if (!(error instanceof DryRunRollback)) throw error;
    out("0069: DRY RUN — rolled back, nothing written. Re-run with --apply to commit.");
    return;
  }
  if (noop) {
    out("0069: nothing to do — drizzle 0128 is applied (`org_package_offers.mode` is gone).");
    return;
  }
  out("0069: APPLIED — committed.");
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
    out(`0069 — ${apply ? "APPLY" : "DRY RUN"}`);
    await runPrepareOfferReach({ apply, out });
    code = 0;
  } catch (error) {
    process.stdout.write(`0069: FAILED, nothing committed — ${getErrorMessage(error)}\n`);
  } finally {
    await closeDb?.();
  }
  process.exit(code);
}
