#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0

/**
 * 0069 — prepare the data drizzle `0128` reshapes (#2569, #2578). Run with this release's image (or
 * checkout), app stopped, `pg_dump` taken, against a database still at drizzle `0125` (beta.74's
 * last), BEFORE the migrations: `0128` refuses to apply while any step below has work left, and a
 * refused boot leaves the database at `0125`. A staging that already refused at `0128`: run this,
 * then restart.
 *
 *   set -a && . ./.env && set +a && bun scripts/migration/0069-prepare-space-reach.ts [--apply]
 *
 * Dry run by default; a second `--apply`, or a run past `0128`, writes nothing. One transaction:
 * 1. For each `available` offer, write a switched-off row (`enabled = false`) in every space of
 *    the organization where beta.74 ran the package off with no row, then turn the offer
 *    `on_by_default` so `0128` changes no space's answer. Audited by the `system` actor as
 *    `package.offer_mode_changed` (beta.74's name for a change of the `mode` that `0128` maps),
 *    `after.reason: offer_reach`, `after.switchedOffSpaceIds`. A written row's `placed_by_offer`
 *    is the release's `offerOnlyRow` (`services/space-packages.ts`).
 * 2. For every platform client (`system_client_ref`) adopted both by an organization (org tier)
 *    and by its default space, which `0128` would home in the same space, merge the space's
 *    adoption into the organization's, which keeps reaching every space: its connections are
 *    re-pointed (`client_ref`), unflagged (both name the same platform registration, so their
 *    refresh tokens stay valid); every space choice naming it (`space_packages.oauth_client_defaults`)
 *    names the organization's; it is deleted, audited by the `system` actor in the default space
 *    as `integration.oauth_client.merged` with the release's payload (`recordClientsMerged`,
 *    `services/oauth-clients.ts`): `after: { keptClientId, systemClientRef }`.
 * 3. `0128` maps every offer to `all_team_spaces = true`, and a team axis leaves no space chosen one
 *    by one: each explicit placement of an offered organization package in a team space other than
 *    its home becomes an offer row (`placed_by_offer = true`, `shared_by` NULL; `enabled`, settings
 *    and schedules kept). Beta.74 writes such rows itself for a space the offer reached with no row.
 *    A system package keeps its explicit rows (the release's `offerOnlyRow`).
 * 4. Beta.74 copied `share_all_spaces` into one share row per team space, and a share made before
 *    the flag cannot be told apart from a copied one (same table, `ON CONFLICT DO NOTHING`): every
 *    team-space share of such a connection is deleted. The flag still serves those spaces.
 * Steps 3 and 4 change no answer; each subject is audited by the `system` actor as the release's
 * `package.access_changed` / `integration.connection.access_changed`, `after.reason:
 * upgrade_axis_covers_team_spaces`, `before.spaceIds` the spaces it no longer chooses.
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

/**
 * Step 3's rows over `space_packages sp`, `packages p`, `spaces s`: the refusal of drizzle `0128`
 * counts EXACTLY these. Every offer is `on_by_default` once step 1 has run.
 */
const AXIS_TEAM_PLACEMENT = sql`(NOT sp.placed_by_offer AND s.owner_user_id IS NULL
  AND p.home_space_id IS DISTINCT FROM s.id AND p.source <> 'system'
  AND EXISTS (SELECT 1 FROM org_package_offers o WHERE o.org_id = s.org_id AND o.package_id = p.id))`;

/** Step 4's rows over `integration_connection_shares sh`, `integration_connections c`, `spaces s`. */
const AXIS_CONNECTION_SHARE = sql`(c.share_all_spaces AND s.owner_user_id IS NULL)`;

const AXIS_REASON = "upgrade_axis_covers_team_spaces";

type Chosen = { org_id: string; subject_id: string; space_id: string };

/** `rows` (sorted by org, subject, space) grouped per subject. */
function bySubject(rows: Chosen[]): { orgId: string; subjectId: string; spaceIds: string[] }[] {
  const groups: { orgId: string; subjectId: string; spaceIds: string[] }[] = [];
  for (const row of rows) {
    const last = groups.at(-1);
    if (last?.orgId === row.org_id && last.subjectId === row.subject_id) {
      last.spaceIds.push(row.space_id);
    } else groups.push({ orgId: row.org_id, subjectId: row.subject_id, spaceIds: [row.space_id] });
  }
  return groups;
}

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

      const placements = bySubject(
        toRows<Chosen>(
          await tx.execute(sql`WITH converted AS (
              UPDATE space_packages sp
              SET placed_by_offer = true, shared_by = NULL, updated_at = now()
              FROM packages p, spaces s
              WHERE p.id = sp.package_id AND s.id = sp.space_id AND ${AXIS_TEAM_PLACEMENT}
              RETURNING s.org_id, sp.package_id AS subject_id, sp.space_id
            )
            SELECT * FROM converted ORDER BY org_id, subject_id, space_id`),
        ),
      );
      for (const p of placements) {
        await tx.execute(sql`INSERT INTO audit_events
            (org_id, actor_type, action, resource_type, resource_id, before, after)
          VALUES (${p.orgId}, 'system', 'package.access_changed', 'package', ${p.subjectId},
            jsonb_build_object('allPersonalSpaces', true, 'allTeamSpaces', true,
              'spaceIds', ${JSON.stringify(p.spaceIds)}::jsonb),
            jsonb_build_object('allPersonalSpaces', true, 'allTeamSpaces', true,
              'spaceIds', '[]'::jsonb, 'reason', ${AXIS_REASON}::text))`);
        out(
          `  ${p.subjectId} in ${p.orgId}: ${p.spaceIds.length} team placement(s) become offer rows: ${p.spaceIds.join(", ")}`,
        );
      }

      const connections = bySubject(
        toRows<Chosen>(
          await tx.execute(sql`WITH deleted AS (
              DELETE FROM integration_connection_shares sh
              USING integration_connections c, spaces s
              WHERE c.id = sh.connection_id AND s.id = sh.space_id AND ${AXIS_CONNECTION_SHARE}
              RETURNING sh.org_id, sh.connection_id AS subject_id, sh.space_id
            )
            SELECT * FROM deleted ORDER BY org_id, subject_id, space_id`),
        ),
      );
      for (const c of connections) {
        await tx.execute(sql`INSERT INTO audit_events
            (org_id, actor_type, action, resource_type, resource_id, before, after)
          VALUES (${c.orgId}, 'system', 'integration.connection.access_changed',
            'integration_connection', ${c.subjectId},
            jsonb_build_object('allTeamSpaces', true, 'spaceIds', ${JSON.stringify(c.spaceIds)}::jsonb),
            jsonb_build_object('allTeamSpaces', true, 'spaceIds', '[]'::jsonb,
              'leftSpaceIds', '[]'::jsonb, 'enteredSpaceIds', '[]'::jsonb,
              'reason', ${AXIS_REASON}::text))`);
        out(
          `  connection ${c.subjectId} in ${c.orgId}: ${c.spaceIds.length} team share(s) deleted, share_all_spaces serves them`,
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

      const count = (groups: { spaceIds: string[] }[]) =>
        groups.reduce((n, g) => n + g.spaceIds.length, 0);
      out(
        `offers turned on_by_default: ${turned.length}, switched-off rows written: ${written.length}, team placements made offer rows: ${count(placements)}, connection shares deleted: ${count(connections)}, adoptions merged: ${pairs.length}, connections re-pointed: ${repointedTotal}, space choices rewritten: ${choicesTotal}`,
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
