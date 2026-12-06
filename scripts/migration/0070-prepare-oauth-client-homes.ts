#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0

/**
 * 0070 — prepare the OAuth clients for their home space (#2578). Run on the previous release
 * (journal through `0127`), app stopped, `pg_dump` taken, BEFORE this release's migrations: drizzle
 * `0128` homes every org-tier client in its organization's default space, and refuses to apply
 * while that would give a default space two adoptions of one platform client.
 *
 *   set -a && . ./.env && set +a && bun scripts/migration/0070-prepare-oauth-client-homes.ts [--apply]
 *
 * Dry run by default (rolled back); a second `--apply` writes nothing; past `0128` it says so and
 * writes nothing. One transaction: for every platform client (`system_client_ref`) adopted both by
 * an organization (org tier) and by its default space, the space's adoption is merged into the
 * organization's, which keeps reaching every space:
 * - its connections are re-pointed (`client_ref`), unflagged: both adoptions name the same platform
 *   registration, so their refresh tokens stay valid;
 * - a space's choice naming it (`space_packages.oauth_client_defaults`) names the organization's;
 * - it is deleted, audited by the `system` actor as `integration.oauth_client.deleted`,
 *   `after.reason: merged_into_org_adoption`, `after.mergedInto`.
 * An auto-provisioned client at a space tier also stops `0128`; none is written since `0043`, so
 * this script does not move one: it names them and exits 1, and `0043 --apply` moves them.
 */

import { parseArgs } from "node:util";
import { sql } from "drizzle-orm";
import { getErrorMessage } from "@appstrate/core/errors";
import { describeDatabaseTarget, exitUnlessDatabaseNamed } from "./lib/database-target.ts";

class DryRunRollback extends Error {}

export interface PrepareOAuthClientHomes {
  merged: { orgId: string; spaceId: string; removedId: string; keptId: string }[];
  repointed: number;
  choicesRewritten: number;
}

export async function runPrepareOAuthClientHomes(options: {
  apply: boolean;
  out: (line: string) => void;
}): Promise<PrepareOAuthClientHomes> {
  const { apply, out } = options;
  // Imported here: `@appstrate/db/client` opens its database on import, after the entry point's guard.
  const { db, toRows } = await import("@appstrate/db/client");
  out(await describeDatabaseTarget());

  const result: PrepareOAuthClientHomes = { merged: [], repointed: 0, choicesRewritten: 0 };
  try {
    await db.transaction(async (tx) => {
      await tx.execute("SET LOCAL lock_timeout = '5s'");
      await tx.execute("SET LOCAL statement_timeout = '300s'");

      const [schema] = toRows<{ has_space_id: boolean }>(
        await tx.execute(sql`SELECT EXISTS (SELECT 1 FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = 'integration_oauth_clients'
            AND column_name = 'space_id') AS has_space_id`),
      );
      if (!schema!.has_space_id) {
        out(
          "drizzle 0128 is applied (`integration_oauth_clients.space_id` is gone): nothing left to do.",
        );
        return;
      }

      const spaceAuto = toRows<{ id: string; org_id: string; space_id: string }>(
        await tx.execute(sql`SELECT id, org_id, space_id FROM integration_oauth_clients
          WHERE auto_provisioned AND space_id IS NOT NULL ORDER BY org_id, id`),
      );
      if (spaceAuto.length > 0) {
        for (const row of spaceAuto) {
          out(`  auto-provisioned client ${row.id} at space ${row.space_id} (org ${row.org_id})`);
        }
        throw new Error(
          `${spaceAuto.length} auto-provisioned client(s) at a space tier: run scripts/migration/0043-promote-auto-clients-to-org.ts --apply, then this script again`,
        );
      }

      const pairs = toRows<{
        org_id: string;
        space_id: string;
        removed_id: string;
        kept_id: string;
        integration_package_id: string;
        auth_key: string;
      }>(
        await tx.execute(sql`SELECT o.org_id, s.id AS space_id, d.id AS removed_id, o.id AS kept_id,
            o.integration_package_id, o.auth_key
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

      for (const pair of pairs) {
        const repointed = toRows<{ id: string }>(
          await tx.execute(sql`UPDATE integration_connections
            SET client_ref = ${pair.kept_id}, updated_at = now()
            WHERE client_ref = ${pair.removed_id}
            RETURNING id`),
        );
        const choices = toRows<{ package_id: string }>(
          await tx.execute(sql`UPDATE space_packages sp
            SET oauth_client_defaults = (
              SELECT jsonb_object_agg(e.key,
                CASE WHEN e.value = to_jsonb(${pair.removed_id}::text)
                  THEN to_jsonb(${pair.kept_id}::text) ELSE e.value END)
              FROM jsonb_each(sp.oauth_client_defaults) e),
              updated_at = now()
            WHERE sp.space_id = ${pair.space_id}
              AND EXISTS (SELECT 1 FROM jsonb_each_text(sp.oauth_client_defaults) e
                WHERE e.value = ${pair.removed_id})
            RETURNING sp.package_id`),
        );
        await tx.execute(sql`DELETE FROM integration_oauth_clients WHERE id = ${pair.removed_id}`);
        await tx.execute(sql`INSERT INTO audit_events
            (org_id, space_id, actor_type, action, resource_type, resource_id, after)
          VALUES (${pair.org_id}, ${pair.space_id}, 'system', 'integration.oauth_client.deleted',
            'integration', ${`${pair.integration_package_id}#${pair.auth_key}#${pair.removed_id}`},
            jsonb_build_object('reason', 'merged_into_org_adoption', 'mergedInto', ${pair.kept_id}::text,
              'repointedConnections', ${repointed.length}::int))`);
        out(
          `  ${pair.removed_id} (default space ${pair.space_id}) merged into ${pair.kept_id}: ${repointed.length} connection(s) re-pointed, ${choices.length} space choice(s) rewritten`,
        );
        result.merged.push({
          orgId: pair.org_id,
          spaceId: pair.space_id,
          removedId: pair.removed_id,
          keptId: pair.kept_id,
        });
        result.repointed += repointed.length;
        result.choicesRewritten += choices.length;
      }

      out(
        `adoptions merged: ${result.merged.length}, connections re-pointed: ${result.repointed}, space choices rewritten: ${result.choicesRewritten}`,
      );
      if (!apply) throw new DryRunRollback();
    });
  } catch (error) {
    if (!(error instanceof DryRunRollback)) throw error;
    out("0070: DRY RUN — rolled back, nothing written. Re-run with --apply to commit.");
    return result;
  }
  out(apply ? "0070: APPLIED — committed." : "0070: DRY RUN — nothing to write.");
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
    await runPrepareOAuthClientHomes({ apply, out });
    code = 0;
  } catch (error) {
    process.stdout.write(`0070: FAILED, nothing committed — ${getErrorMessage(error)}\n`);
  } finally {
    await closeDb?.();
  }
  process.exit(code);
}
