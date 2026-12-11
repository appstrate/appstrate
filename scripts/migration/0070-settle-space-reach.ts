#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0

/**
 * 0070 — settle the rows drizzle `0128` leaves out of the space reach (#2569, #2578). Run after the
 * release's migrations (through `0131`) have applied and BEFORE the app starts (`pg_dump` first):
 * the release refuses to boot while any step below has work left (the `0070` entry of
 * `PENDING_DATA_SCRIPTS`, `apps/api/src/lib/boot-guards/pending-data-scripts.ts`). Why each step,
 * and rollback: scripts/migration/README.md, "0070".
 *
 *   set -a && . ./.env && set +a && bun scripts/migration/0070-settle-space-reach.ts [--apply]
 *
 * One transaction:
 * 1. Each explicit placement of an offered organization package in a team space other than its
 *    home becomes an offer row (`placed_by_offer = true`, `shared_by` NULL; `enabled`, settings and
 *    schedules kept). A system package keeps its explicit rows (the release's `offerOnlyRow`).
 * 2. Every team-space share of a connection with `all_team_spaces` is deleted.
 *    Steps 1 and 2 are audited per subject by the `system` actor as `package.access_changed` /
 *    `integration.connection.access_changed`, `after.reason: upgrade_axis_covers_team_spaces`,
 *    `before.spaceIds` the spaces no longer chosen.
 * 3. Every OAuth client still in its former space tier (`space_id` X set, `0128` gave it every
 *    space) reaches X instead, then `space_id` is set NULL: nothing to add when X is its
 *    integration's home (`packages.home_space_id`, reached implicitly), X chosen when it is another
 *    team space, nothing when X was a personal space (a personal space derives its reach from its
 *    owner's team spaces). Settled, it also reaches its integration's home, which the former tier
 *    did not serve. Audited by the `system` actor in the integration's home as
 *    `integration.oauth_client.access_changed` (`before.spaceId` X, or `before.spaceOwnerUserId`
 *    its owner when X is personal, `after.reason: upgrade_former_space_tier`,
 *    `after.enteredSpaceIds` the home when it is not X), plus `integration.oauth_client.space_entered`
 *    in it.
 * Dry run by default (rolled back); `--apply` commits and exits 1 unless nothing is left; a second
 * `--apply` writes nothing. Targets `DATABASE_URL` or `PGLITE_DATA_DIR`, exits 2 with neither
 * (`lib/database-target.ts`).
 */

import { parseArgs } from "node:util";
import { sql } from "drizzle-orm";
import { getErrorMessage } from "@appstrate/core/errors";
import { describeDatabaseTarget, exitUnlessDatabaseNamed } from "./lib/database-target.ts";

class DryRunRollback extends Error {}

const AXIS_REASON = "upgrade_axis_covers_team_spaces";

type Subject = { orgId: string; subjectId: string; spaceIds: string[] };
/** How a former space-tier client reaches its former space: implicitly (its integration's home), chosen, or not at all (a personal space). */
type FormerTierReach = "home" | "chosen" | "personal";

export interface SettleSpaceReach {
  placements: Subject[];
  shares: Subject[];
  clients: {
    orgId: string;
    clientId: string;
    integrationId: string;
    authKey: string;
    spaceId: string;
    reach: FormerTierReach;
  }[];
}

export async function runSettleSpaceReach(options: {
  apply: boolean;
  out: (line: string) => void;
}): Promise<SettleSpaceReach> {
  const { apply, out } = options;
  // Imported here: `@appstrate/db/client` opens its database on import, after the entry guard.
  const { db, toRows } = await import("@appstrate/db/client");
  // The boot guard's own predicates: what it counts is exactly what this script clears.
  const { PENDING_DATA_SCRIPTS, SPACE_REACH_ROWS } =
    await import("../../apps/api/src/lib/boot-guards/pending-data-scripts.ts");
  const { axisTeamPlacement, axisConnectionShare, formerTierClient } = SPACE_REACH_ROWS;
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
    clients: [],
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
            WHERE p.id = sp.package_id AND s.id = sp.space_id AND ${axisTeamPlacement}
            RETURNING s.org_id, sp.package_id, sp.space_id, p.home_space_id
          ), grouped AS (
            SELECT c.org_id, c.package_id AS subject_id, c.home_space_id,
              jsonb_agg(c.space_id ORDER BY c.space_id) AS space_ids
            FROM converted c
            GROUP BY c.org_id, c.package_id, c.home_space_id
          ), audited AS (
            INSERT INTO audit_events (org_id, space_id, actor_type, action, resource_type, resource_id, before, after)
            SELECT org_id, home_space_id, 'system', 'package.access_changed', 'package', subject_id,
              jsonb_build_object('allTeamSpaces', true, 'spaceIds', space_ids),
              jsonb_build_object('allTeamSpaces', true,
                'spaceIds', '[]'::jsonb, 'leftSpaceIds', '[]'::jsonb, 'enteredSpaceIds', '[]'::jsonb,
                'reason', ${AXIS_REASON}::text)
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
            WHERE c.id = sh.connection_id AND s.id = sh.space_id AND ${axisConnectionShare}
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

      result.clients = toRows<{
        org_id: string;
        client_id: string;
        integration_package_id: string;
        auth_key: string;
        space_id: string;
        reach: FormerTierReach;
      }>(
        await tx.execute(sql`WITH former AS (
            SELECT c.id, c.org_id, c.space_id, p.home_space_id, c.integration_package_id, c.auth_key,
              c.integration_package_id || '#' || c.auth_key || '#' || c.id AS resource_id,
              CASE WHEN s.owner_user_id IS NULL THEN jsonb_build_object('spaceId', c.space_id)
                ELSE jsonb_build_object('spaceId', NULL, 'spaceOwnerUserId', s.owner_user_id)
              END AS before,
              CASE WHEN p.home_space_id IS NOT DISTINCT FROM c.space_id THEN 'home'
                WHEN s.owner_user_id IS NULL THEN 'chosen' ELSE 'personal' END AS reach
            FROM integration_oauth_clients c
            JOIN packages p ON p.id = c.integration_package_id
            JOIN spaces s ON s.id = c.space_id
            WHERE ${formerTierClient}
          ), chosen AS (
            INSERT INTO integration_oauth_client_spaces (client_id, space_id, org_id)
            SELECT id, space_id, org_id FROM former WHERE reach = 'chosen'
          ), settled AS (
            UPDATE integration_oauth_clients c
            SET space_id = NULL, all_team_spaces = false, updated_at = now()
            FROM former f WHERE c.id = f.id
          ), entered AS (
            SELECT id, home_space_id AS space_id FROM former WHERE home_space_id <> space_id
          ), audited AS (
            INSERT INTO audit_events (org_id, space_id, actor_type, action, resource_type, resource_id, before, after)
            SELECT f.org_id, f.home_space_id, 'system', 'integration.oauth_client.access_changed',
              'integration', f.resource_id, f.before,
              jsonb_build_object('allTeamSpaces', false,
                'spaceIds', CASE WHEN f.reach = 'chosen' THEN jsonb_build_array(f.space_id)
                  ELSE '[]'::jsonb END,
                'leftSpaceIds', '[]'::jsonb,
                'enteredSpaceIds', coalesce((SELECT jsonb_agg(e.space_id ORDER BY e.space_id)
                  FROM entered e WHERE e.id = f.id), '[]'::jsonb),
                'reason', 'upgrade_former_space_tier')
            FROM former f
            UNION ALL
            SELECT f.org_id, e.space_id, 'system', 'integration.oauth_client.space_entered',
              'integration', f.resource_id, NULL, jsonb_build_object('spaceId', e.space_id)
            FROM entered e JOIN former f ON f.id = e.id
          )
          SELECT org_id, id AS client_id, integration_package_id, auth_key, space_id, reach
          FROM former ORDER BY org_id, id`),
      ).map((row) => ({
        orgId: row.org_id,
        clientId: row.client_id,
        integrationId: row.integration_package_id,
        authKey: row.auth_key,
        spaceId: row.space_id,
        reach: row.reach,
      }));
      for (const client of result.clients) {
        out(
          client.reach === "personal"
            ? `  client ${client.clientId} (${client.integrationId}, auth ${client.authKey}) in ${client.orgId}: former personal space ${client.spaceId}: reaches only its integration's home (a platform integration's reaches no space): widen it (\`PUT …/access\`) or delete it`
            : `  client ${client.clientId} in ${client.orgId}: former space ${client.spaceId} reached ${client.reach === "home" ? "as its integration's home" : "as a chosen team space"}`,
        );
      }
      const count = (subjects: Subject[]) => subjects.reduce((n, s) => n + s.spaceIds.length, 0);
      out(
        `team placements made offer rows: ${count(result.placements)}, connection shares deleted: ${count(result.shares)}, former space-tier clients settled: ${result.clients.length}`,
      );
      if (!apply) throw new DryRunRollback();
    });
  } catch (error) {
    if (!(error instanceof DryRunRollback)) throw error;
    out("0070: DRY RUN — rolled back, nothing written. Re-run with --apply to commit.");
    return result;
  }
  const left = await PENDING_DATA_SCRIPTS.find(
    (e) => e.script === "scripts/migration/0070-settle-space-reach.ts",
  )!.pending(db);
  out(`rows left: ${left}`);
  if (left !== 0) throw new Error("rows are left");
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
