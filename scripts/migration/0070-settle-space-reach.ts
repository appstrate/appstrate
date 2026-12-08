#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0

/**
 * 0070 — settle the rows drizzle `0128` leaves out of the space reach (#2569, #2578). Run after
 * `0128` has applied and BEFORE the app starts (`pg_dump` first): the release refuses to boot while
 * any step below has work left (the `0070` entry of `PENDING_DATA_SCRIPTS`,
 * `apps/api/src/lib/boot-guards/pending-data-scripts.ts`). Why each step, and rollback:
 * scripts/migration/README.md, "0070".
 *
 *   set -a && . ./.env && set +a && bun scripts/migration/0070-settle-space-reach.ts [--apply]
 *
 * One transaction:
 * 1. Each explicit placement of an offered organization package in a team space other than its
 *    home, where the offer's team axis is on, becomes an offer row (`placed_by_offer = true`,
 *    `shared_by` NULL; `enabled`, settings and schedules kept). A system package keeps its explicit
 *    rows (the release's `offerOnlyRow`).
 * 2. Every team-space share of a connection with `all_team_spaces` is deleted.
 *    Steps 1 and 2 are audited per subject by the `system` actor as `package.access_changed` /
 *    `integration.connection.access_changed`, `after.reason: upgrade_axis_covers_team_spaces`,
 *    `before.spaceIds` the spaces no longer chosen.
 * Steps 3 to 5 take the unflagged (`placed_by_offer = false`) personal-space rows of a system
 * integration not active by default:
 * 3. For each (organization, integration) with such a row switched on and no offer, write the offer
 *    `{ all_personal_spaces: true, all_team_spaces: false }` (`offered_by` NULL, the default
 *    `applyFirstPublishDefaultAccess` writes), audited `package.access_changed`
 *    (`after.reason: upgrade_kept_personal_rows`, `spaceIds: []`) and `package.space_entered` in
 *    each personal space. An existing offer is left as it is.
 * 4. Delete the unflagged rows no offer reaches, with their per-space settings.
 * 5. Flag `placed_by_offer` on the others.
 * 6. Every OAuth client still in its former space tier (`space_id` X set, `0128` gave it both axes)
 *    reaches X instead, then `space_id` is set NULL: nothing to add when X is its integration's home
 *    (`packages.home_space_id`, reached implicitly), X chosen when it is another team space, every
 *    personal space (`all_personal_spaces`) when it is another personal space. Settled, it also
 *    reaches its integration's home, which the former tier did not serve. Audited by the `system`
 *    actor in the integration's home as `integration.oauth_client.access_changed` (`before.spaceId`
 *    X, or `before.spaceOwnerUserId` its owner when X is personal, `after.reason:
 *    upgrade_former_space_tier`, `after.enteredSpaceIds` every space it serves besides X), plus
 *    `integration.oauth_client.space_entered` in each of them. The dry run lists the clients
 *    settled with `all_personal_spaces`: an organization administrator alone governs them.
 *    Each space whose default client for an auth (`resolveSpaceDefault`, read with the former
 *    tiers before and the settled reach after) would change keeps its former default as its own
 *    choice (`space_packages.oauth_client_defaults`, where `updateSpacePackage` would write it),
 *    audited `integration.default_client.set` in that space; where it cannot, the dry run lists
 *    the default as lost.
 * Dry run by default (rolled back); `--apply` commits and exits 1 unless nothing is left; a second
 * `--apply` writes nothing. Targets `DATABASE_URL` or `PGLITE_DATA_DIR`, exits 2 with neither
 * (`lib/database-target.ts`).
 */

import { parseArgs } from "node:util";
import { sql } from "drizzle-orm";
import { getErrorMessage } from "@appstrate/core/errors";
import { describeDatabaseTarget, exitUnlessDatabaseNamed } from "./lib/database-target.ts";

class DryRunRollback extends Error {}

const PERSONAL_OFFER = sql`EXISTS (SELECT 1 FROM org_package_offers o
  WHERE o.org_id = s.org_id AND o.package_id = p.id AND o.all_personal_spaces)`;

/** Over `packages p`, `spaces s`: an offer of the organization reaches the space. */
const OFFER_REACHES = sql`EXISTS (SELECT 1 FROM org_package_offers o
  WHERE o.org_id = s.org_id AND o.package_id = p.id
    AND CASE WHEN s.owner_user_id IS NULL THEN o.all_team_spaces ELSE o.all_personal_spaces END)`;

const AXIS_REASON = "upgrade_axis_covers_team_spaces";

type Row = { space_id: string; package_id: string };
/** A space's default client for one auth of an integration. */
type SpaceDefault = {
  orgId: string;
  spaceId: string;
  integrationId: string;
  authKey: string;
  clientId: string;
};
const FORMER_TIER_REASON = "upgrade_former_space_tier";
type Subject = { orgId: string; subjectId: string; spaceIds: string[] };
/** How a former space-tier client reaches its former space: implicitly, chosen, or every personal space. */
type FormerTierReach = "home" | "chosen" | "personal";

export interface SettleSpaceReach {
  placements: Subject[];
  shares: Subject[];
  offered: { orgId: string; packageId: string }[];
  deleted: Row[];
  flagged: Row[];
  clients: {
    orgId: string;
    clientId: string;
    integrationId: string;
    authKey: string;
    spaceId: string;
    reach: FormerTierReach;
  }[];
  defaults: { preserved: SpaceDefault[]; lost: SpaceDefault[] };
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
  // The boot guard's own predicates: what it counts is exactly what this script clears.
  const { PENDING_DATA_SCRIPTS, SPACE_REACH_ROWS, UPGRADE_ACTIVE_BY_DEFAULT } =
    await import("../../apps/api/src/lib/boot-guards/pending-data-scripts.ts");
  const { axisTeamPlacement, axisConnectionShare, unflagged, formerTierClient } = SPACE_REACH_ROWS;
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
    clients: [],
    defaults: { preserved: [], lost: [] },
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
            SELECT c.org_id, c.package_id AS subject_id, c.home_space_id, o.all_personal_spaces,
              jsonb_agg(c.space_id ORDER BY c.space_id) AS space_ids
            FROM converted c
            JOIN org_package_offers o ON o.org_id = c.org_id AND o.package_id = c.package_id
            GROUP BY c.org_id, c.package_id, c.home_space_id, o.all_personal_spaces
          ), audited AS (
            INSERT INTO audit_events (org_id, space_id, actor_type, action, resource_type, resource_id, before, after)
            SELECT org_id, home_space_id, 'system', 'package.access_changed', 'package', subject_id,
              jsonb_build_object('allPersonalSpaces', all_personal_spaces, 'allTeamSpaces', true,
                'spaceIds', space_ids),
              jsonb_build_object('allPersonalSpaces', all_personal_spaces, 'allTeamSpaces', true,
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

      result.offered = toRows<{ org_id: string; package_id: string }>(
        await tx.execute(sql`WITH offered AS (
            INSERT INTO org_package_offers (org_id, package_id, all_personal_spaces, all_team_spaces)
            SELECT DISTINCT s.org_id, p.id, true, false
            FROM space_packages sp
            JOIN packages p ON p.id = sp.package_id
            JOIN spaces s ON s.id = sp.space_id
            WHERE ${unflagged} AND sp.enabled
              AND NOT EXISTS (SELECT 1 FROM org_package_offers o
                WHERE o.org_id = s.org_id AND o.package_id = p.id)
            RETURNING org_id, package_id
          ), entered AS (
            SELECT o.org_id, o.package_id, s.id AS space_id
            FROM offered o JOIN spaces s ON s.org_id = o.org_id AND s.owner_user_id IS NOT NULL
          ), audited AS (
            INSERT INTO audit_events (org_id, space_id, actor_type, action, resource_type, resource_id, before, after)
            SELECT o.org_id, NULL, 'system', 'package.access_changed', 'package', o.package_id,
              jsonb_build_object('allPersonalSpaces', false, 'allTeamSpaces', false, 'spaceIds', '[]'::jsonb),
              jsonb_build_object('allPersonalSpaces', true, 'allTeamSpaces', false, 'spaceIds', '[]'::jsonb,
                'leftSpaceIds', '[]'::jsonb,
                'enteredSpaceIds', coalesce((SELECT jsonb_agg(e.space_id ORDER BY e.space_id) FROM entered e
                  WHERE e.org_id = o.org_id AND e.package_id = o.package_id), '[]'::jsonb),
                'reason', 'upgrade_kept_personal_rows')
            FROM offered o
            UNION ALL
            SELECT org_id, space_id, 'system', 'package.space_entered', 'package', package_id, NULL,
              jsonb_build_object('spaceId', space_id)
            FROM entered
          )
          SELECT org_id, package_id FROM offered ORDER BY org_id, package_id`),
      ).map((row) => ({ orgId: row.org_id, packageId: row.package_id }));
      for (const offer of result.offered) {
        out(`  ${offer.packageId} in ${offer.orgId}: offered to every personal space`);
      }

      result.deleted = toRows<Row>(
        await tx.execute(sql`DELETE FROM space_packages sp USING packages p, spaces s
          WHERE p.id = sp.package_id AND s.id = sp.space_id
            AND ${unflagged} AND NOT sp.enabled AND NOT ${PERSONAL_OFFER}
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
          WHERE p.id = sp.package_id AND s.id = sp.space_id AND ${unflagged} AND ${PERSONAL_OFFER}
          RETURNING sp.space_id, sp.package_id`),
      ).sort(byPackageThenSpace);
      for (const row of result.flagged) {
        out(`  ${row.package_id} in ${row.space_id}: placed_by_offer false → true`);
      }

      // Every auth a former space-tier client serves, and the spaces of its organization.
      const auths = toRows<{ org_id: string; integration_id: string; auth_key: string }>(
        await tx.execute(sql`SELECT DISTINCT c.org_id, c.integration_package_id AS integration_id, c.auth_key
          FROM integration_oauth_clients c WHERE ${formerTierClient}
          ORDER BY c.org_id, integration_id, c.auth_key`),
      );
      const authKey = (orgId: string, integrationId: string, key: string) =>
        `${orgId} ${integrationId} ${key}`;
      const authKeys = JSON.stringify(
        auths.map((a) => authKey(a.org_id, a.integration_id, a.auth_key)),
      );
      const orgIds = JSON.stringify([...new Set(auths.map((a) => a.org_id))]);
      const integrationIds = JSON.stringify([...new Set(auths.map((a) => a.integration_id))]);
      const spacesOf = Map.groupBy(
        toRows<{ id: string; org_id: string; personal: boolean }>(
          await tx.execute(sql`SELECT id, org_id, owner_user_id IS NOT NULL AS personal FROM spaces
            WHERE org_id::text IN (SELECT jsonb_array_elements_text(${orgIds}::jsonb)) ORDER BY id`),
        ),
        (space) => space.org_id,
      );
      // Step 6 writes no choice: read once, for both answers.
      const choices = new Map(
        toRows<{ space_id: string; package_id: string; defaults: Record<string, string> }>(
          await tx.execute(sql`SELECT sp.space_id, sp.package_id, sp.oauth_client_defaults AS defaults
            FROM space_packages sp JOIN spaces s ON s.id = sp.space_id
            WHERE s.org_id::text IN (SELECT jsonb_array_elements_text(${orgIds}::jsonb))
              AND sp.package_id IN (SELECT jsonb_array_elements_text(${integrationIds}::jsonb))`),
        ).map((row) => [`${row.space_id} ${row.package_id}`, row.defaults]),
      );
      /** Each space's default for each of `auths`, keyed by space and auth (`resolveSpaceDefault`). */
      const spaceDefaults = async () => {
        const clients = toRows<{
          id: string;
          org_id: string;
          integration_id: string;
          auth_key: string;
          space_id: string | null;
          all_personal_spaces: boolean;
          all_team_spaces: boolean;
          is_default: boolean;
          home_space_id: string | null;
          chosen: string[];
        }>(
          await tx.execute(sql`SELECT c.id, c.org_id, c.integration_package_id AS integration_id,
              c.auth_key, c.space_id, c.all_personal_spaces, c.all_team_spaces, c.is_default,
              p.home_space_id,
              coalesce(jsonb_agg(cs.space_id) FILTER (WHERE cs.space_id IS NOT NULL), '[]'::jsonb) AS chosen
            FROM integration_oauth_clients c
            JOIN packages p ON p.id = c.integration_package_id
            LEFT JOIN integration_oauth_client_spaces cs ON cs.client_id = c.id
            WHERE NOT c.auto_provisioned
              AND c.org_id::text || ' ' || c.integration_package_id || ' ' || c.auth_key
                IN (SELECT jsonb_array_elements_text(${authKeys}::jsonb))
            GROUP BY c.id, p.home_space_id`),
        );
        const byAuth = Map.groupBy(clients, (c) => authKey(c.org_id, c.integration_id, c.auth_key));
        const resolved = new Map<string, SpaceDefault | null>();
        for (const auth of auths) {
          const group = byAuth.get(authKey(auth.org_id, auth.integration_id, auth.auth_key)) ?? [];
          for (const space of spacesOf.get(auth.org_id) ?? []) {
            // The release's reach; a client still in its former tier reaches that space alone.
            const reaching = group.filter((c) =>
              c.space_id !== null
                ? c.space_id === space.id
                : c.home_space_id === space.id ||
                  (space.personal
                    ? c.all_personal_spaces
                    : c.all_team_spaces || c.chosen.includes(space.id)),
            );
            const choice = choices.get(`${space.id} ${auth.integration_id}`)?.[auth.auth_key];
            const client =
              reaching.find((c) => c.id === choice) ??
              reaching.find((c) => c.is_default) ??
              (reaching.length === 1 ? reaching[0] : undefined);
            resolved.set(
              `${space.id} ${authKey(auth.org_id, auth.integration_id, auth.auth_key)}`,
              client
                ? {
                    orgId: auth.org_id,
                    spaceId: space.id,
                    integrationId: auth.integration_id,
                    authKey: auth.auth_key,
                    clientId: client.id,
                  }
                : null,
            );
          }
        }
        return resolved;
      };
      const formerDefaults = await spaceDefaults();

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
            SET space_id = NULL, all_personal_spaces = (f.reach = 'personal'),
              all_team_spaces = false, updated_at = now()
            FROM former f WHERE c.id = f.id
          ), entered AS (
            SELECT f.id, s.id AS space_id
            FROM former f JOIN spaces s ON s.org_id = f.org_id
            WHERE s.id <> f.space_id AND (s.id = f.home_space_id
              OR (f.reach = 'personal' AND s.owner_user_id IS NOT NULL))
          ), audited AS (
            INSERT INTO audit_events (org_id, space_id, actor_type, action, resource_type, resource_id, before, after)
            SELECT f.org_id, f.home_space_id, 'system', 'integration.oauth_client.access_changed',
              'integration', f.resource_id, f.before,
              jsonb_build_object('allPersonalSpaces', f.reach = 'personal', 'allTeamSpaces', false,
                'spaceIds', CASE WHEN f.reach = 'chosen' THEN jsonb_build_array(f.space_id)
                  ELSE '[]'::jsonb END,
                'leftSpaceIds', '[]'::jsonb,
                'enteredSpaceIds', coalesce((SELECT jsonb_agg(e.space_id ORDER BY e.space_id)
                  FROM entered e WHERE e.id = f.id), '[]'::jsonb),
                'reason', ${FORMER_TIER_REASON}::text)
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
          `  client ${client.clientId} in ${client.orgId}: former space ${client.spaceId} reached ${client.reach === "home" ? "as its integration's home" : client.reach === "chosen" ? "as a chosen team space" : "with every personal space"}`,
        );
      }
      const everyPersonal = result.clients.filter((client) => client.reach === "personal");
      if (everyPersonal.length > 0) {
        out(
          "clients settled with all_personal_spaces (every member's personal space; only an organization administrator governs them):",
        );
        for (const client of everyPersonal) {
          out(
            `  client ${client.clientId} in ${client.orgId}: integration ${client.integrationId}, auth ${client.authKey}, former space ${client.spaceId}`,
          );
        }
      }

      // A space whose default would change keeps the former one as its own choice, where
      // `updateSpacePackage` would write it: on its row, else on a row it may take.
      const settledDefaults = await spaceDefaults();
      for (const [key, former] of formerDefaults) {
        if (former === null || settledDefaults.get(key)?.clientId === former.clientId) continue;
        const choice = sql`jsonb_build_object(${former.authKey}::text, ${former.clientId}::text)`;
        const kept =
          toRows(
            await tx.execute(sql`UPDATE space_packages
              SET oauth_client_defaults = oauth_client_defaults || ${choice}, updated_at = now()
              WHERE space_id = ${former.spaceId} AND package_id = ${former.integrationId}
              RETURNING space_id`),
          ).length > 0 ||
          toRows(
            await tx.execute(sql`INSERT INTO space_packages
                (space_id, package_id, enabled, placed_by_offer, oauth_client_defaults)
              SELECT s.id, p.id, t.offered OR t.by_default,
                p.home_space_id IS DISTINCT FROM s.id AND t.offered
                  AND (p.source <> 'system' OR (s.owner_user_id IS NOT NULL AND NOT t.by_default)),
                ${choice}
              FROM packages p
              JOIN spaces s ON s.id = ${former.spaceId}
              CROSS JOIN LATERAL (SELECT ${OFFER_REACHES} AS offered,
                ${UPGRADE_ACTIVE_BY_DEFAULT} AS by_default) t
              WHERE p.id = ${former.integrationId}
                AND (p.source = 'system' OR p.home_space_id IS NOT DISTINCT FROM s.id OR t.offered)
                AND (s.owner_user_id IS NULL OR p.home_space_id IS NOT DISTINCT FROM s.id
                  OR t.offered OR t.by_default)
              RETURNING space_id`),
          ).length > 0;
        if (!kept) {
          result.defaults.lost.push(former);
          continue;
        }
        await tx.execute(sql`INSERT INTO audit_events
            (org_id, space_id, actor_type, action, resource_type, resource_id, after)
          VALUES (${former.orgId}, ${former.spaceId}, 'system', 'integration.default_client.set',
            'integration', ${`${former.integrationId}#${former.authKey}`},
            jsonb_build_object('clientRef', ${former.clientId}::text, 'level', 'space',
              'reason', ${FORMER_TIER_REASON}::text))`);
        result.defaults.preserved.push(former);
      }
      for (const d of result.defaults.preserved) {
        out(
          `  space ${d.spaceId} keeps client ${d.clientId} as its default for ${d.integrationId} auth ${d.authKey}, written as its own choice`,
        );
      }
      for (const d of result.defaults.lost) {
        out(
          `  default lost: space ${d.spaceId}, integration ${d.integrationId}, auth ${d.authKey} (client ${d.clientId} before): the space holds no row of it and may not take one`,
        );
      }

      const count = (subjects: Subject[]) => subjects.reduce((n, s) => n + s.spaceIds.length, 0);
      out(
        `team placements made offer rows: ${count(result.placements)}, connection shares deleted: ${count(result.shares)}, offers written: ${result.offered.length}, rows deleted: ${result.deleted.length}, rows flagged: ${result.flagged.length}, former space-tier clients settled: ${result.clients.length}, space defaults kept as a choice: ${result.defaults.preserved.length}, space defaults lost: ${result.defaults.lost.length}`,
      );
      if (!apply) throw new DryRunRollback();
    });
  } catch (error) {
    if (!(error instanceof DryRunRollback)) throw error;
    out("0070: DRY RUN — rolled back, nothing written. Re-run with --apply to commit.");
    return result;
  }
  const left = await PENDING_DATA_SCRIPTS.find((e) => e.after === "0128")!.pending(db);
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
