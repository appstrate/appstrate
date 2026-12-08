#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0

/**
 * 0069 — prepare the data drizzle `0128` reshapes (#2569, #2578). Run with this release's image (or
 * checkout), app stopped, `pg_dump` taken, against a database still before `0128` (at `0125`,
 * beta.74's last, or at `0127` on an embedded database), BEFORE `0128`: it refuses to apply while a
 * step below has work left. Below the beta.74 floor, this script refuses first, writing nothing.
 * Upgrade order, rollback and staging: scripts/migration/README.md, "0069".
 *
 *   set -a && . ./.env && set +a && bun scripts/migration/0069-prepare-space-reach.ts [--apply]
 *
 * Dry run by default; a second `--apply`, or a run past `0128`, writes nothing. One transaction:
 * 1. For each `available` offer, write a switched-off row (`enabled = false`) in every space of
 *    the organization where beta.74 ran the package off with no row, then turn the offer
 *    `on_by_default`. Audited by the `system` actor as `package.offer_mode_changed`,
 *    `after.reason: offer_reach`, `after.switchedOffSpaceIds`. A written row's `placed_by_offer`
 *    is the release's `offerOnlyRow` (`services/space-packages.ts`).
 * 2. Every group of adoptions of one platform client (`system_client_ref`) in one organization, in
 *    any tiers, merges into one kept adoption: the organization's if the group has it, else the
 *    lowest id, which is widened to the organization (`space_id` NULL, audited
 *    `integration.oauth_client.access_changed`, `after.reason: upgrade_merged_adoptions`). Each other
 *    adoption's connections are re-pointed (`client_ref`), every space choice naming it
 *    (`space_packages.oauth_client_defaults`) names the kept one, and it is deleted, audited
 *    `integration.oauth_client.merged`, `before: { spaceId }`, `after: { keptClientId,
 *    systemClientRef }`. Both by the `system` actor in the integration's home; a personal former
 *    space is named by its owner (`before: { spaceId: null, spaceOwnerUserId }`).
 * 3. After step 2, so a merged adoption's rows stay in their space: each user's connection
 *    scoped to the space whose own client minted it is widened to the organization (`space_id`
 *    NULL, `origin_space_id` that space, shares kept, a label the owner holds at organization scope
 *    renamed `<label> (n)`), a row delegated in the user's name included. Audited as
 *    `integration.connection.access_changed`, `after.reason: upgrade_former_space_client`.
 * 4. Every auto-provisioned client flagged default is unflagged (beta.74's `0051`).
 */

import { parseArgs } from "node:util";
import { sql } from "drizzle-orm";
import { getErrorMessage } from "@appstrate/core/errors";
import { dedupeLabel } from "@appstrate/core/dedupe-label";
import { CONNECTION_LABEL_MAX } from "../../apps/api/src/lib/connection-label.ts";
import { describeDatabaseTarget, exitUnlessDatabaseNamed } from "./lib/database-target.ts";

class DryRunRollback extends Error {}

async function runPrepareSpaceReach(options: {
  apply: boolean;
  out: (line: string) => void;
}): Promise<void> {
  const { apply, out } = options;
  let noop = false;
  // Imported here: `@appstrate/db/client` opens its database on import, after the entry guard.
  const { db, toRows } = await import("@appstrate/db/client");
  const { UPGRADE_ACTIVE_BY_DEFAULT } =
    await import("../../apps/api/src/lib/boot-guards/pending-data-scripts.ts");
  /** The release's `offerOnlyRow` for `p` in `s`, under an offer that reaches every space. */
  const PLACED_BY_OFFER = sql`(p.home_space_id IS DISTINCT FROM s.id AND (p.source IS DISTINCT FROM 'system'
    OR (s.owner_user_id IS NOT NULL AND NOT ${UPGRADE_ACTIVE_BY_DEFAULT})))`;
  out(await describeDatabaseTarget());

  try {
    await db.transaction(async (tx) => {
      await tx.execute("SET LOCAL lock_timeout = '5s'");
      await tx.execute("SET LOCAL statement_timeout = '300s'");

      // `0128` drops `mode`: its absence says `0128` is applied.
      const [schema] = toRows<{ has_mode: boolean }>(
        await tx.execute(sql`SELECT EXISTS (SELECT 1 FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = 'org_package_offers'
            AND column_name = 'mode') AS has_mode`),
      );
      if (!schema!.has_mode) {
        noop = true;
        return;
      }

      // `0128`'s floor counts, refused before anything else as `0128` refuses them.
      const [floor] = toRows<{ auto: number; defaults: number }>(
        await tx.execute(sql`SELECT
            count(*) FILTER (WHERE space_id IS NOT NULL AND auto_provisioned)::int AS auto,
            count(*) FILTER (WHERE space_id IS NOT NULL AND is_default)::int AS defaults
          FROM integration_oauth_clients`),
      );
      if (floor!.auto > 0 || floor!.defaults > 0) {
        throw new Error(
          `${floor!.auto} auto-provisioned and ${floor!.defaults} default OAuth client(s) in a space tier: this database is below the upgrade floor v1.0.0-beta.74 with its data scripts run (0043 and 0065, at tag v1.0.0-beta.74)`,
        );
      }

      const turned = toRows<{ org_id: string; package_id: string; space_ids: string[] }>(
        await tx.execute(sql`WITH written AS (
            INSERT INTO space_packages (space_id, package_id, enabled, placed_by_offer)
            SELECT s.id, p.id, false, ${PLACED_BY_OFFER}
            FROM org_package_offers o
            JOIN packages p ON p.id = o.package_id
            JOIN spaces s ON s.org_id = o.org_id
            WHERE o.mode = 'available'
              AND NOT ${UPGRADE_ACTIVE_BY_DEFAULT}
              AND NOT EXISTS (SELECT 1 FROM space_packages sp
                WHERE sp.space_id = s.id AND sp.package_id = p.id)
            RETURNING space_id, package_id
          ), turned AS (
            UPDATE org_package_offers SET mode = 'on_by_default'
            WHERE mode = 'available'
            RETURNING org_id, package_id
          ), grouped AS (
            SELECT t.org_id, t.package_id, COALESCE(jsonb_agg(w.space_id ORDER BY w.space_id)
                FILTER (WHERE w.space_id IS NOT NULL), '[]'::jsonb) AS space_ids
            FROM turned t
            LEFT JOIN (written w JOIN spaces s ON s.id = w.space_id)
              ON s.org_id = t.org_id AND w.package_id = t.package_id
            GROUP BY t.org_id, t.package_id
          ), audited AS (
            INSERT INTO audit_events (org_id, actor_type, action, resource_type, resource_id, before, after)
            SELECT org_id, 'system', 'package.offer_mode_changed', 'package', package_id,
              jsonb_build_object('mode', 'available'),
              jsonb_build_object('orgId', org_id::text, 'mode', 'on_by_default',
                'reason', 'offer_reach', 'switchedOffSpaceIds', space_ids)
            FROM grouped
          )
          SELECT org_id, package_id, space_ids FROM grouped ORDER BY org_id, package_id`),
      );
      let written = 0;
      for (const offer of turned) {
        const ids = offer.space_ids;
        written += ids.length;
        out(
          `  ${offer.package_id} in ${offer.org_id}: available → on_by_default, switched off in ${ids.length} space(s)${ids.length > 0 ? `: ${ids.join(", ")}` : ""}`,
        );
      }

      // Every adoption of one platform client in one organization, in any tier, beside another:
      // the org-tier one is kept if the group has it, else the lowest id. Audited in the
      // integration's home, where the release audits a client.
      const adoptions = toRows<{
        id: string;
        kept_id: string;
        org_id: string;
        space_id: string | null;
        audit_space_id: string | null;
        resource_id: string;
        system_client_ref: string;
        before: Record<string, string | null>;
      }>(
        await tx.execute(sql`WITH grouped AS (
            SELECT c.id, c.org_id, c.space_id, c.system_client_ref, p.home_space_id,
              c.integration_package_id || '#' || c.auth_key || '#' || c.id AS resource_id,
              first_value(c.id) OVER adoption AS kept_id, count(*) OVER adoption AS n,
              CASE WHEN s.owner_user_id IS NULL THEN jsonb_build_object('spaceId', c.space_id)
                ELSE jsonb_build_object('spaceId', NULL, 'spaceOwnerUserId', s.owner_user_id)
              END AS before
            FROM integration_oauth_clients c
            JOIN packages p ON p.id = c.integration_package_id
            LEFT JOIN spaces s ON s.id = c.space_id
            WHERE c.system_client_ref IS NOT NULL
            WINDOW adoption AS (
              PARTITION BY c.org_id, c.integration_package_id, c.auth_key, c.system_client_ref
              ORDER BY c.space_id IS NOT NULL, c.id
              ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)
          )
          SELECT id, kept_id, org_id, space_id, home_space_id AS audit_space_id, resource_id,
            system_client_ref, before
          FROM grouped WHERE n > 1
          ORDER BY org_id, kept_id, id`),
      );
      let merged = 0;
      let promoted = 0;
      let repointedTotal = 0;
      let choicesTotal = 0;
      for (const row of adoptions) {
        if (row.id === row.kept_id) {
          if (row.space_id === null) continue;
          await tx.execute(sql`UPDATE integration_oauth_clients SET space_id = NULL, updated_at = now()
            WHERE id = ${row.id}`);
          await tx.execute(sql`INSERT INTO audit_events
              (org_id, space_id, actor_type, action, resource_type, resource_id, before, after)
            VALUES (${row.org_id}, ${row.audit_space_id}, 'system',
              'integration.oauth_client.access_changed', 'integration', ${row.resource_id},
              ${JSON.stringify(row.before)}::jsonb,
              jsonb_build_object('spaceId', NULL, 'leftSpaceIds', '[]'::jsonb,
                'enteredSpaceIds', '[]'::jsonb, 'reason', 'upgrade_merged_adoptions'))`);
          out(`  ${row.id} (space ${row.space_id}) kept and widened to the organization`);
          promoted += 1;
          continue;
        }
        const repointed = toRows<{ id: string }>(
          await tx.execute(sql`UPDATE integration_connections
            SET client_ref = ${row.kept_id}, updated_at = now()
            WHERE client_ref = ${row.id}
            RETURNING id`),
        );
        const choices = toRows<{ space_id: string }>(
          await tx.execute(sql`UPDATE space_packages sp
            SET oauth_client_defaults = (
              SELECT jsonb_object_agg(e.key,
                CASE WHEN e.value = to_jsonb(${row.id}::text)
                  THEN to_jsonb(${row.kept_id}::text) ELSE e.value END)
              FROM jsonb_each(sp.oauth_client_defaults) e),
              updated_at = now()
            WHERE EXISTS (SELECT 1 FROM jsonb_each_text(sp.oauth_client_defaults) e
              WHERE e.value = ${row.id})
            RETURNING sp.space_id`),
        );
        await tx.execute(sql`DELETE FROM integration_oauth_clients WHERE id = ${row.id}`);
        await tx.execute(sql`INSERT INTO audit_events
            (org_id, space_id, actor_type, action, resource_type, resource_id, before, after)
          VALUES (${row.org_id}, ${row.audit_space_id}, 'system', 'integration.oauth_client.merged',
            'integration', ${row.resource_id}, ${JSON.stringify(row.before)}::jsonb,
            jsonb_build_object('keptClientId', ${row.kept_id}::text,
              'systemClientRef', ${row.system_client_ref}::text))`);
        out(
          `  ${row.id} (space ${row.space_id}) merged into ${row.kept_id}: ${repointed.length} connection(s) re-pointed, ${choices.length} space choice(s) rewritten`,
        );
        merged += 1;
        repointedTotal += repointed.length;
        choicesTotal += choices.length;
      }

      // `0128`'s refusal counts exactly these rows.
      const toWiden = toRows<{
        id: string;
        org_id: string;
        space_id: string;
        integration_package_id: string;
        user_id: string;
        label: string;
      }>(
        await tx.execute(sql`SELECT c.id, c.org_id, c.space_id, c.integration_package_id, c.user_id, c.label
          FROM integration_connections c
          JOIN integration_oauth_clients o
            ON o.id::text = c.client_ref AND o.org_id = c.org_id AND o.space_id = c.space_id
          WHERE c.user_id IS NOT NULL
          ORDER BY c.id
          FOR UPDATE OF c`),
      );
      // `idx_integration_conn_owner_label` at organization scope: (org, integration, owner).
      const taken = new Map<string, Set<string>>();
      for (const row of toWiden) {
        const key = `${row.org_id} ${row.integration_package_id} ${row.user_id}`;
        let labels = taken.get(key);
        if (!labels) {
          labels = new Set(
            toRows<{ label: string }>(
              await tx.execute(sql`SELECT label FROM integration_connections
                WHERE org_id = ${row.org_id} AND space_id IS NULL
                  AND integration_package_id = ${row.integration_package_id} AND user_id = ${row.user_id}`),
            ).map((r) => r.label),
          );
          taken.set(key, labels);
        }
        const label = dedupeLabel(row.label, labels, { maxLength: CONNECTION_LABEL_MAX });
        labels.add(label);
        await tx.execute(sql`UPDATE integration_connections
          SET space_id = NULL, origin_space_id = ${row.space_id}, label = ${label}, updated_at = now()
          WHERE id = ${row.id}`);
        await tx.execute(sql`INSERT INTO audit_events
            (org_id, actor_type, action, resource_type, resource_id, before, after)
          VALUES (${row.org_id}, 'system', 'integration.connection.access_changed',
            'integration_connection', ${row.id},
            jsonb_build_object('spaceId', ${row.space_id}::text, 'label', ${row.label}::text),
            jsonb_build_object('spaceId', NULL, 'originSpaceId', ${row.space_id}::text,
              'label', ${label}::text, 'leftSpaceIds', '[]'::jsonb, 'enteredSpaceIds', '[]'::jsonb,
              'reason', 'upgrade_former_space_client'))`);
        out(
          `  connection ${row.id} widened from ${row.space_id}${label === row.label ? "" : `, relabeled ${JSON.stringify(row.label)} → ${JSON.stringify(label)}`}`,
        );
      }

      const unflagged = toRows<{ id: string }>(
        await tx.execute(sql`UPDATE integration_oauth_clients SET is_default = false, updated_at = now()
          WHERE auto_provisioned AND is_default
          RETURNING id`),
      );

      out(
        `offers turned on_by_default: ${turned.length}, switched-off rows written: ${written}, adoptions merged: ${merged}, adoptions widened to the organization: ${promoted}, connections re-pointed: ${repointedTotal}, space choices rewritten: ${choicesTotal}, connections widened: ${toWiden.length}, auto-provisioned clients unflagged: ${unflagged.length}`,
      );
      if (!apply) throw new DryRunRollback();
    });
  } catch (error) {
    if (!(error instanceof DryRunRollback)) throw error;
    out("0069: DRY RUN — rolled back, nothing written. Re-run with --apply to commit.");
    return;
  }
  out(
    noop
      ? "0069: nothing to do — drizzle 0128 is applied (`org_package_offers.mode` is gone)."
      : "0069: APPLIED — committed.",
  );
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
    await runPrepareSpaceReach({ apply, out });
    code = 0;
  } catch (error) {
    process.stdout.write(`0069: FAILED, nothing committed — ${getErrorMessage(error)}\n`);
  } finally {
    await closeDb?.();
  }
  process.exit(code);
}
