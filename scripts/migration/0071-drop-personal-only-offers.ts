#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0

/**
 * 0071 — prepare the data drizzle `0131` reshapes: a personal space no longer receives an offer, it
 * derives its reach from its owner's team spaces, so an offer reaching no team space has nothing
 * left to reach. Run with this release's image (or checkout), app stopped, `pg_dump` taken,
 * against a database at `0129` (or `0128`), BEFORE `0131`: that migration refuses to apply while an
 * offer reaches no team space. Such rows only exist on databases that ran main between #2573 and
 * this change (staging, dev); none in production. Upgrade order: scripts/migration/README.md,
 * "0071".
 *
 *   set -a && . ./.env && set +a && bun scripts/migration/0071-drop-personal-only-offers.ts [--apply]
 *
 * Dry run by default; a second `--apply`, or a run past `0131`, writes nothing. One transaction:
 * every `org_package_offers` row with `all_team_spaces = false` is deleted, the withdrawal the
 * platform writes for an offer: `package.access_changed` in the package's home (the organization
 * for a system package) by the `system` actor, `after.reason: personal_axis_retired`, plus
 * `package.space_left` in each personal space of the organization. A package's personal-space rows
 * are left as they are.
 */

import { parseArgs } from "node:util";
import { sql } from "drizzle-orm";
import { getErrorMessage } from "@appstrate/core/errors";
import { describeDatabaseTarget, exitUnlessDatabaseNamed } from "./lib/database-target.ts";

class DryRunRollback extends Error {}

export interface DroppedOffer {
  orgId: string;
  packageId: string;
  personalSpaceIds: string[];
}

export async function runDropPersonalOnlyOffers(options: {
  apply: boolean;
  out: (line: string) => void;
}): Promise<{ noop: boolean; dropped: DroppedOffer[] }> {
  const { apply, out } = options;
  let noop = false;
  let dropped: DroppedOffer[] = [];
  // Imported here: `@appstrate/db/client` opens its database on import, after the entry guard.
  const { db, toRows } = await import("@appstrate/db/client");
  out(await describeDatabaseTarget());

  try {
    await db.transaction(async (tx) => {
      await tx.execute("SET LOCAL lock_timeout = '5s'");
      await tx.execute("SET LOCAL statement_timeout = '300s'");

      // `0131` drops `all_personal_spaces`: its absence says `0131` is applied.
      const [schema] = toRows<{ has_axis: boolean }>(
        await tx.execute(sql`SELECT EXISTS (SELECT 1 FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = 'org_package_offers'
            AND column_name = 'all_personal_spaces') AS has_axis`),
      );
      if (!schema!.has_axis) {
        noop = true;
        return;
      }

      dropped = toRows<{ org_id: string; package_id: string; space_ids: string[] }>(
        await tx.execute(sql`WITH deleted AS (
            DELETE FROM org_package_offers WHERE NOT all_team_spaces
            RETURNING org_id, package_id, all_personal_spaces
          ), grouped AS (
            SELECT d.org_id, d.package_id, p.home_space_id, d.all_personal_spaces,
              coalesce((SELECT jsonb_agg(s.id ORDER BY s.id) FROM spaces s
                WHERE s.org_id = d.org_id AND s.owner_user_id IS NOT NULL), '[]'::jsonb) AS space_ids
            FROM deleted d JOIN packages p ON p.id = d.package_id
          ), audited AS (
            INSERT INTO audit_events (org_id, space_id, actor_type, action, resource_type, resource_id, before, after)
            SELECT org_id, home_space_id, 'system', 'package.access_changed', 'package', package_id,
              jsonb_build_object('allPersonalSpaces', all_personal_spaces, 'allTeamSpaces', false,
                'spaceIds', '[]'::jsonb),
              jsonb_build_object('allPersonalSpaces', false, 'allTeamSpaces', false,
                'spaceIds', '[]'::jsonb, 'leftSpaceIds', '[]'::jsonb, 'enteredSpaceIds', '[]'::jsonb,
                'reason', 'personal_axis_retired')
            FROM grouped
            UNION ALL
            SELECT g.org_id, s.id, 'system', 'package.space_left', 'package', g.package_id, NULL,
              jsonb_build_object('spaceId', s.id)
            FROM grouped g
            JOIN spaces s ON s.org_id = g.org_id AND s.owner_user_id IS NOT NULL
            WHERE g.all_personal_spaces
          )
          SELECT org_id, package_id, space_ids FROM grouped ORDER BY org_id, package_id`),
      ).map((row) => ({
        orgId: row.org_id,
        packageId: row.package_id,
        personalSpaceIds: row.space_ids,
      }));
      for (const offer of dropped) {
        out(
          `  ${offer.packageId} in ${offer.orgId}: offer reaching no team space deleted, ${offer.personalSpaceIds.length} personal space(s) left`,
        );
      }
      out(`offers deleted: ${dropped.length}`);
      if (!apply) throw new DryRunRollback();
    });
  } catch (error) {
    if (!(error instanceof DryRunRollback)) throw error;
    out("0071: DRY RUN — rolled back, nothing written. Re-run with --apply to commit.");
    return { noop, dropped };
  }
  out(
    noop
      ? "0071: nothing to do — drizzle 0131 is applied (`org_package_offers.all_personal_spaces` is gone)."
      : "0071: APPLIED — committed.",
  );
  return { noop, dropped };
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
    await runDropPersonalOnlyOffers({ apply, out });
    code = 0;
  } catch (error) {
    process.stdout.write(`0071: FAILED, nothing committed — ${getErrorMessage(error)}\n`);
  } finally {
    await closeDb?.();
  }
  process.exit(code);
}
