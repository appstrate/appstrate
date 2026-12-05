#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0

/**
 * 0069 — prepare the data for the offer reach (#2569):
 *
 *   set -a && . ./.env && set +a && \
 *     bun scripts/migration/0069-prepare-offer-reach.ts [--apply]
 *
 * Run on the floor `v1.0.0-beta.74` schema (drizzle journal through `0126`), the app stopped and
 * `pg_dump` taken, BEFORE this release's migrations: drizzle `0127` makes every offer reach every
 * space, placed AND active, and refuses to apply while an `available` offer remains. Dry run by
 * default (rolled back); `--apply` commits; a second `--apply` writes nothing. Targets
 * `DATABASE_URL` or `PGLITE_DATA_DIR`, exits 2 with neither (`lib/database-target.ts`).
 *
 * In one transaction:
 * 1. every `space_packages` row the release counts as placed by an offer but beta.74 wrote with
 *    `placed_by_offer = false` (a system package not active by default, in a personal space) is
 *    flagged, so the release's retraction, which deletes exactly the flagged rows, reaches it;
 * 2. for every `available` offer, each space of the organization where beta.74 ran the package OFF
 *    with no row of its own (no `space_packages` row, and not active by the deployment's default)
 *    gets a switched-off row, `enabled = false`, so it stays off once the offer activates; then the
 *    offer becomes `on_by_default`, which 0127 maps like any other.
 * Rules and audit shape: README section "Detail — prepare the offer reach".
 */

import { parseArgs } from "node:util";
import { sql } from "drizzle-orm";
import { getErrorMessage } from "@appstrate/core/errors";
import { PLATFORM_META_KEY } from "@appstrate/core/integration";
import { describeDatabaseTarget, exitUnlessDatabaseNamed } from "./lib/database-target.ts";

class DryRunRollback extends Error {}

export interface PrepareOfferReach {
  /** Existing rows set `placed_by_offer = true`. */
  flagged: { spaceId: string; packageId: string }[];
  /** Offers turned `on_by_default`, with the spaces given a switched-off row. */
  offers: { orgId: string; packageId: string; spaceIds: string[] }[];
  rowsWritten: number;
}

/**
 * `isActiveByDefault` (`services/package-activation.ts`), the same in beta.74 and the release: a
 * non-integration shipped by the deployment, or a system integration bound to the runtime
 * (`isRuntimeBoundIntegration` on the manifest the boot sync stores in `draft_manifest`).
 */
const ACTIVE_BY_DEFAULT = sql`(p.source = 'system' AND (p.type <> 'integration'
  OR jsonb_typeof(p.draft_manifest -> '_meta' -> ${PLATFORM_META_KEY}::text) IS NOT DISTINCT FROM 'object'))`;

/**
 * The release's `placed_by_offer` for a row a door writes for package `p` in space `s`
 * (`offerOnlyRow`, `services/space-packages.ts`): outside the home, for a package the deployment
 * does not ship, or for a system package not active by default in a personal space.
 */
const PLACED_BY_OFFER = sql`(p.home_space_id IS DISTINCT FROM s.id AND (p.source IS DISTINCT FROM 'system'
  OR (s.owner_user_id IS NOT NULL AND NOT ${ACTIVE_BY_DEFAULT})))`;

export async function runPrepareOfferReach(options: {
  apply: boolean;
  out: (line: string) => void;
}): Promise<PrepareOfferReach> {
  const { apply, out } = options;
  // Imported here: `@appstrate/db/client` opens its database on import, after the entry point's guard.
  const { db, toRows } = await import("@appstrate/db/client");
  out(await describeDatabaseTarget());

  const result: PrepareOfferReach = { flagged: [], offers: [], rowsWritten: 0 };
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
        out("drizzle 0127 is applied (`org_package_offers.mode` is gone): nothing left to do.");
        return;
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
        result.flagged.push({ spaceId: row.space_id, packageId: row.package_id });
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
      result.rowsWritten = written.length;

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
        result.offers.push({ orgId: offer.org_id, packageId: offer.package_id, spaceIds });
      }

      out(
        `rows flagged placed_by_offer: ${result.flagged.length}, offers turned on_by_default: ${result.offers.length}, switched-off rows written: ${result.rowsWritten}`,
      );
      if (!apply) throw new DryRunRollback();
    });
  } catch (error) {
    if (!(error instanceof DryRunRollback)) throw error;
    out("0069: DRY RUN — rolled back, nothing written. Re-run with --apply to commit.");
    return result;
  }
  out(apply ? "0069: APPLIED — committed." : "0069: DRY RUN — nothing to write.");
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
