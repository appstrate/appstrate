#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0

/**
 * 0065 — every OAuth client default becomes explicit:
 *
 *   set -a && . ./.env && set +a && \
 *     bun scripts/migration/0065-explicit-oauth-client-defaults.ts [--apply]
 *
 * Run once, at the release (the same window as the boot guard), after drizzle `0125` has applied and BEFORE the app starts (`pg_dump` first): the platform
 * refuses to boot until it has run (the `0065` entry of `PENDING_DATA_SCRIPTS`,
 * `apps/api/src/lib/boot-guards/pending-data-scripts.ts`). Dry run by default (rolled back);
 * `--apply` commits; a second `--apply` writes nothing. Targets `DATABASE_URL` or
 * `PGLITE_DATA_DIR`, exits 2 with neither (`lib/database-target.ts`).
 *
 * Until now a default was a flag on a client row, with an implicit fallback to the oldest manual
 * client when none was flagged. The release reads the org default from the flag alone and a
 * space's default from its choice on the integration's placement row
 * (`space_packages.oauth_client_defaults`); the defaults the old rules produced are written down,
 * in one transaction:
 *
 *   a. every flagged space row becomes a space choice;
 *   b. a space with manual clients of its own, none flagged, whose org flags none for that auth,
 *      and has no choice yet chooses its oldest one (the old fallback);
 *   c. an org tier (org, integration, auth) with manual clients and none flagged flags its oldest;
 *   d. every space row's flag is cleared (the flag means the org default).
 *
 * It acts while the boot guard would refuse (flagged space rows, or an org tier with manual clients
 * and none flagged; `PENDING` below, the guard's predicate) or while no space choice exists
 * anywhere, which holds before the release and stops at the first choice after it. So a re-run
 * after the release, when a space may legitimately hold own clients with no choice, writes nothing,
 * and a database whose only implicit defaults are step b's is still made explicit.
 *
 * A choice lands on the space's placement row. A space placed without one (system package, home,
 * an organization offer that reaches the space) gets the row `updateSpacePackage`
 * (`apps/api/src/services/space-packages.ts`) would create: `enabled` true only under an offer that
 * reaches the space, which is what `isActiveWithoutRow` (`services/package-activation.ts`) gives an
 * integration holding OAuth clients (such an integration is never runtime-bound), and
 * `placed_by_offer` as `offerOnlyRow`. An offer reaches a team space when it takes
 * `all_team_spaces`, and a personal space when its `personal_spaces` is `all`, or `admins` and the
 * space's owner is an owner or admin of the organization (`offerReachesSpaceSql`,
 * `services/package-placement.ts`). A space where the integration is not placed at all gets no
 * choice: it is counted and listed instead.
 *
 * An auto-provisioned client is never a default and is left alone.
 */

import { parseArgs } from "node:util";
import { sql, type SQL } from "drizzle-orm";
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
  /** Steps a and b: placement rows created to hold a choice. */
  placementRowsCreated: number;
  /** Steps a and b: choices not written, the integration being placed nowhere in that space. */
  unplacedSpaceChoices: DefaultRow[];
  /** Step c: org clients flagged as their tier's default. */
  orgDefaultsFlagged: DefaultRow[];
  /** Step d: space rows whose flag was cleared. */
  spaceFlagsCleared: number;
}

/**
 * The `0065` entry of `PENDING_DATA_SCRIPTS`, verbatim (the script test holds the two equal): flagged
 * space rows (steps a and d) and org tiers with manual clients and none flagged (step c).
 */
export const PENDING = sql`SELECT (
  (SELECT count(*) FROM integration_oauth_clients WHERE space_id IS NOT NULL AND is_default)
  + (SELECT count(*) FROM (
      SELECT DISTINCT g.org_id, g.integration_package_id, g.auth_key
      FROM integration_oauth_clients g
      WHERE g.space_id IS NULL
        AND NOT g.auto_provisioned
        AND NOT EXISTS (SELECT 1 FROM integration_oauth_clients f
          WHERE f.org_id = g.org_id AND f.space_id IS NULL
            AND f.integration_package_id = g.integration_package_id
            AND f.auth_key = g.auth_key
            AND f.is_default)
    ) AS unflagged)
)::int AS pending`;

type Raw = { integration_id: string; auth_key: string; client_id: string; space_id: string | null };
type Placement = "row" | "created" | "unplaced";

/**
 * Write the space choices `picks` selects (`space_id`, `integration_id`, `auth_key`, `client_id`),
 * skipping any (space, integration, auth) that already holds a choice, onto the space's placement
 * row, created where the integration is placed without one. Returns every pick with its placement.
 */
const writeSpaceChoices = (picks: SQL) => sql`
  WITH pick AS (${picks}),
  cand AS (
    SELECT k.space_id, k.integration_id, k.auth_key, k.client_id,
      CASE
        WHEN sp.space_id IS NOT NULL THEN 'row'
        WHEN p.source = 'system' OR p.home_space_id = k.space_id OR o.package_id IS NOT NULL
          THEN 'created'
        ELSE 'unplaced'
      END AS placement,
      o.package_id IS NOT NULL AS enabled_without_row,
      p.source <> 'system' AND p.home_space_id IS DISTINCT FROM k.space_id AS offer_only
    FROM pick k
    JOIN spaces s ON s.id = k.space_id
    JOIN packages p ON p.id = k.integration_id
    LEFT JOIN space_packages sp ON sp.space_id = k.space_id AND sp.package_id = k.integration_id
    LEFT JOIN org_package_offers o ON o.org_id = s.org_id AND o.package_id = k.integration_id
      AND CASE WHEN s.owner_user_id IS NULL THEN o.all_team_spaces
        ELSE o.personal_spaces = 'all'
          OR (o.personal_spaces = 'admins' AND EXISTS (SELECT 1 FROM org_members m
            WHERE m.org_id = s.org_id AND m.user_id = s.owner_user_id
              AND m.role IN ('owner', 'admin')))
      END
    WHERE NOT COALESCE(sp.oauth_client_defaults ? k.auth_key, false)
  ),
  grouped AS (
    SELECT space_id, integration_id, placement,
      bool_or(enabled_without_row) AS enabled, bool_or(offer_only) AS placed_by_offer,
      jsonb_object_agg(auth_key, client_id) AS choices
    FROM cand WHERE placement <> 'unplaced'
    GROUP BY space_id, integration_id, placement
  ),
  updated AS (
    UPDATE space_packages sp
    SET oauth_client_defaults = sp.oauth_client_defaults || g.choices, updated_at = now()
    FROM grouped g
    WHERE g.placement = 'row' AND sp.space_id = g.space_id AND sp.package_id = g.integration_id
    RETURNING 1
  ),
  inserted AS (
    INSERT INTO space_packages (space_id, package_id, enabled, placed_by_offer, oauth_client_defaults)
    SELECT space_id, integration_id, enabled, placed_by_offer, choices
    FROM grouped WHERE placement = 'created'
    RETURNING 1
  )
  SELECT integration_id, auth_key, client_id::text AS client_id, space_id, placement FROM cand
  ORDER BY space_id, integration_id, auth_key`;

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
  out(await describeDatabaseTarget());

  const result: ExplicitClientDefaults = {
    flaggedSpaceChoices: [],
    fallbackSpaceChoices: [],
    placementRowsCreated: 0,
    unplacedSpaceChoices: [],
    orgDefaultsFlagged: [],
    spaceFlagsCleared: 0,
  };
  let nothingPending = false;
  try {
    await db.transaction(async (tx) => {
      await tx.execute("SET LOCAL lock_timeout = '5s'");
      await tx.execute("SET LOCAL statement_timeout = '300s'");

      const pending = toRows<{ pending: number }>(await tx.execute(PENDING))[0]?.pending ?? 0;
      const anyChoice =
        toRows<{ any: boolean }>(
          await tx.execute(sql`SELECT EXISTS (SELECT 1 FROM space_packages
            WHERE oauth_client_defaults <> '{}'::jsonb) AS any`),
        )[0]?.any ?? false;
      if (pending === 0 && anyChoice) {
        nothingPending = true;
        return;
      }

      const placed = new Set<string>();
      const spaceChoices = async (picks: SQL, origin: string): Promise<DefaultRow[]> => {
        const rows = toRows<Raw & { placement: Placement }>(
          await tx.execute(writeSpaceChoices(picks)),
        );
        const written: DefaultRow[] = [];
        for (const row of rows) {
          const choice = toDefaultRow(row);
          if (row.placement === "unplaced") {
            result.unplacedSpaceChoices.push(choice);
            out(
              `  ${row.space_id}: ${row.integration_id} ${row.auth_key} → ${origin} client ${row.client_id} NOT written: the integration is not placed in this space`,
            );
            continue;
          }
          if (row.placement === "created") placed.add(`${row.space_id}|${row.integration_id}`);
          written.push(choice);
          out(
            `  ${row.space_id}: ${row.integration_id} ${row.auth_key} → ${origin} client ${row.client_id}`,
          );
        }
        return written;
      };

      result.flaggedSpaceChoices = await spaceChoices(
        sql`SELECT DISTINCT ON (space_id, integration_package_id, auth_key)
            space_id, integration_package_id AS integration_id, auth_key, id AS client_id
          FROM integration_oauth_clients
          WHERE space_id IS NOT NULL AND is_default
          ORDER BY space_id, integration_package_id, auth_key, created_at, id`,
        "flagged",
      );

      result.fallbackSpaceChoices = await spaceChoices(
        sql`SELECT DISTINCT ON (c.space_id, c.integration_package_id, c.auth_key)
            c.space_id, c.integration_package_id AS integration_id, c.auth_key, c.id AS client_id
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
          ORDER BY c.space_id, c.integration_package_id, c.auth_key, c.created_at, c.id`,
        "oldest",
      );
      result.placementRowsCreated = placed.size;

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
      out(`placement rows created to hold a choice: ${result.placementRowsCreated}`);
      out(
        `space choices not written (integration not placed): ${result.unplacedSpaceChoices.length}`,
      );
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
