#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0

/**
 * 0069 — prepare the data drizzle `0128` reshapes (#2569, #2578). Run with this release's image (or
 * checkout), app stopped, `pg_dump` taken, against a database still at drizzle `0125` (beta.74's
 * last), BEFORE the migrations: `0128` refuses to apply while a step below has work left, and a
 * refused boot leaves the database at `0125`. A staging that already refused at `0128`: run this,
 * then restart.
 *
 *   set -a && . ./.env && set +a && bun scripts/migration/0069-prepare-space-reach.ts [--apply]
 *
 * Dry run by default; a second `--apply`, or a run past `0128`, writes nothing. One transaction:
 * 1. For each `available` offer, write a switched-off row (`enabled = false`) in every space of
 *    the organization where beta.74 ran the package off with no row, then turn the offer
 *    `on_by_default` so `0128` changes no existing space's answer. Audited by the `system` actor as
 *    `package.offer_mode_changed` (beta.74's name for a change of the `mode` that `0128` maps),
 *    `after.reason: offer_reach`, `after.switchedOffSpaceIds`. A written row's `placed_by_offer`
 *    is the release's `offerOnlyRow` (`services/space-packages.ts`).
 * 2. For every platform client (`system_client_ref`) adopted both by an organization (org tier)
 *    and by its default space, which `0128` would home in the same space, merge the space's
 *    adoption into the organization's, which keeps reaching every space: its connections are
 *    re-pointed (`client_ref`) and otherwise left as they are (both name the same platform
 *    registration, so their refresh tokens stay valid); every space choice naming it
 *    (`space_packages.oauth_client_defaults`) names the organization's; it is deleted, audited by
 *    the `system` actor in the default space as `integration.oauth_client.merged` with the
 *    release's payload (`recordHomedClients`, `services/oauth-clients.ts`):
 *    `after: { keptClientId, systemClientRef }`.
 * Steps 1 and 2 leave a database beta.74 still serves as before.
 * 3. Beta.74 gave a connection its minting client's tier, so a user's connection made through a
 *    space's own client stays in that space; the release scopes a member's connection to the
 *    organization, bounded by its client's reach, and `0128` homes each space client in its space
 *    reaching nothing else. Each such row is widened as beta.74's `0041` did (`space_id` NULL,
 *    `origin_space_id` the space, shares kept, a label the owner holds at organization scope
 *    renamed `<label> (n)`), after step 2, so a merged adoption's rows (now the organization's
 *    client) stay in the default space. A row delegated in the user's name cannot be told apart
 *    and is widened too: its client reaches that space alone, so it serves where it did until an
 *    administrator widens the client. Audited as the release's
 *    `integration.connection.access_changed`, `after.reason: upgrade_former_space_client`. Booted
 *    again, beta.74 serves a widened row to its owner in every space (its scope is the row's
 *    tier) but resolves its client at the organization's tier, where a space client is not: it
 *    cannot refresh the row, which needs reconnecting once its token expires.
 * What the team axis of `0128` leaves chosen one by one is `0070`'s, after the migrations.
 */

import { parseArgs } from "node:util";
import { sql } from "drizzle-orm";
import { getErrorMessage } from "@appstrate/core/errors";
import { PLATFORM_META_KEY } from "@appstrate/core/integration";
import { dedupeLabel } from "@appstrate/core/dedupe-label";
import { CONNECTION_LABEL_MAX } from "../../apps/api/src/lib/connection-label.ts";
import { describeDatabaseTarget, exitUnlessDatabaseNamed } from "./lib/database-target.ts";

class DryRunRollback extends Error {}

/** `isActiveByDefault` (`services/package-activation.ts`), identical in beta.74 and the release. */
const ACTIVE_BY_DEFAULT = sql`(p.source = 'system' AND (p.type <> 'integration'
  OR jsonb_typeof(p.draft_manifest -> '_meta' -> ${PLATFORM_META_KEY}::text) IS NOT DISTINCT FROM 'object'))`;

/** The release's `offerOnlyRow` for `p` in `s`, under an offer that reaches every space. */
const PLACED_BY_OFFER = sql`(p.home_space_id IS DISTINCT FROM s.id AND (p.source IS DISTINCT FROM 'system'
  OR (s.owner_user_id IS NOT NULL AND NOT ${ACTIVE_BY_DEFAULT})))`;

async function runPrepareSpaceReach(options: {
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

      // `0128` drops `mode` and renames `space_id` in one transaction: one probe answers for both.
      const [schema] = toRows<{ has_mode: boolean }>(
        await tx.execute(sql`SELECT EXISTS (SELECT 1 FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = 'org_package_offers'
            AND column_name = 'mode') AS has_mode`),
      );
      if (!schema!.has_mode) {
        noop = true;
        return;
      }

      const turned = toRows<{ org_id: string; package_id: string; space_ids: string[] }>(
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

      const pairs = toRows<{
        org_id: string;
        space_id: string;
        removed_id: string;
        kept_id: string;
        integration_package_id: string;
        auth_key: string;
        system_client_ref: string;
      }>(
        await tx.execute(sql`SELECT o.org_id, s.id AS space_id, d.id AS removed_id, o.id AS kept_id,
            o.integration_package_id, o.auth_key, o.system_client_ref
          FROM integration_oauth_clients o
          JOIN spaces s ON s.org_id = o.org_id AND s.is_default
          JOIN integration_oauth_clients d
            ON d.org_id = o.org_id AND d.space_id = s.id
           AND d.integration_package_id = o.integration_package_id
           AND d.auth_key = o.auth_key AND d.system_client_ref = o.system_client_ref
          WHERE o.space_id IS NULL AND o.system_client_ref IS NOT NULL
          ORDER BY o.org_id, d.id
          FOR UPDATE OF o, d`),
      );
      let repointedTotal = 0;
      let choicesTotal = 0;
      for (const pair of pairs) {
        const repointed = toRows<{ id: string }>(
          await tx.execute(sql`UPDATE integration_connections
            SET client_ref = ${pair.kept_id}, updated_at = now()
            WHERE client_ref = ${pair.removed_id}
            RETURNING id`),
        );
        const choices = toRows<{ space_id: string }>(
          await tx.execute(sql`UPDATE space_packages sp
            SET oauth_client_defaults = (
              SELECT jsonb_object_agg(e.key,
                CASE WHEN e.value = to_jsonb(${pair.removed_id}::text)
                  THEN to_jsonb(${pair.kept_id}::text) ELSE e.value END)
              FROM jsonb_each(sp.oauth_client_defaults) e),
              updated_at = now()
            WHERE EXISTS (SELECT 1 FROM jsonb_each_text(sp.oauth_client_defaults) e
              WHERE e.value = ${pair.removed_id})
            RETURNING sp.space_id`),
        );
        await tx.execute(sql`DELETE FROM integration_oauth_clients WHERE id = ${pair.removed_id}`);
        await tx.execute(sql`INSERT INTO audit_events
            (org_id, space_id, actor_type, action, resource_type, resource_id, after)
          VALUES (${pair.org_id}, ${pair.space_id}, 'system', 'integration.oauth_client.merged',
            'integration', ${`${pair.integration_package_id}#${pair.auth_key}#${pair.removed_id}`},
            jsonb_build_object('keptClientId', ${pair.kept_id}::text,
              'systemClientRef', ${pair.system_client_ref}::text))`);
        out(
          `  ${pair.removed_id} (default space ${pair.space_id}) merged into ${pair.kept_id}: ${repointed.length} connection(s) re-pointed, ${choices.length} space choice(s) rewritten`,
        );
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

      out(
        `offers turned on_by_default: ${turned.length}, switched-off rows written: ${written}, adoptions merged: ${pairs.length}, connections re-pointed: ${repointedTotal}, space choices rewritten: ${choicesTotal}, connections widened: ${toWiden.length}`,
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
