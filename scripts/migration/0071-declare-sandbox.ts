#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0

/**
 * 0071 — every agent stored before this release declares `@appstrate/sandbox`, required (#2646).
 * Run after the release's migrations (drizzle `0135`) and before it first serves (`pg_dump`
 * first): it refuses to boot while a manifest below is left (the `0071` entry of
 * `PENDING_DATA_SCRIPTS`, `apps/api/src/lib/boot-guards/pending-data-scripts.ts`). Why, and
 * rollback: scripts/migration/README.md, "0071".
 *
 *   set -a && . ./.env && set +a && bun scripts/migration/0071-declare-sandbox.ts [--apply]
 *
 * A run receives the terminal and file tools (`bash`, `read`, `write`, `edit`, `grep`, `find`,
 * `ls`) and a workspace only when its agent declares the `@appstrate/sandbox` system integration.
 * Every agent written before this release had them without declaring anything, and nothing in a
 * manifest tells which of them uses them, so each one declares it. The script rewrites each agent
 * manifest (the package's `type`; an inline run's shadow is none) in `package_versions.manifest`
 * and `packages.draft_manifest` that does not declare the sandbox with `required: true`:
 *
 *   1. `dependencies.integrations."@appstrate/sandbox"` = `^1.0.0` (an existing string range is
 *      kept; any other value declares nothing and is replaced);
 *   2. `integrations_configuration."@appstrate/sandbox".required` = `true`, the entry's other keys
 *      kept;
 *   3. a rewritten version gains the `package_version_dependencies` row of the dependency, as
 *      publishing writes it (`storeVersionDependencies`), `ON CONFLICT DO NOTHING`;
 *   4. a rewritten draft's `lock_version` is incremented, as every draft write does: an editor tab
 *      opened before the window then saves against a stale `If-Match` and is refused.
 *
 * The window is "the release has never served this database", read from it, not given: its first
 * boot syncs the sandbox system package, so the script selects nothing once that row exists.
 * Nothing written after it is an agent stored before the release, and a timestamp would not say
 * so: a draft settled against its latest version, or a version whose content is replaced, keeps
 * an older one. The boot guard counts exactly what the script selects, so staging can apply it
 * unattended.
 *
 * Organizations are never crossed: each write is one organization's rows (a system agent, no
 * organization, is its own group), and the script prints what it rewrites per organization and
 * store. A package without a draft (NULL column) has no manifest and is not selected. A manifest
 * the rewrite cannot merge into (itself not an object, e.g. JSON `null`, or `dependencies`,
 * `dependencies.integrations`, `integrations_configuration` or its `"@appstrate/sandbox"` entry
 * present but not an object) is left untouched and listed; it keeps the boot refused until fixed
 * by hand.
 *
 * One transaction. Dry run by default (rolled back); `--apply` commits and exits 1 unless the boot
 * guard's count is then 0; a second `--apply` writes nothing. Targets `DATABASE_URL` or
 * `PGLITE_DATA_DIR`, exits 2 with neither (`lib/database-target.ts`).
 */

import { parseArgs } from "node:util";
import { sql, type SQL } from "drizzle-orm";
import { getErrorMessage } from "@appstrate/core/errors";
import { parseScopedName } from "@appstrate/core/naming";
import { describeDatabaseTarget, exitUnlessDatabaseNamed } from "./lib/database-target.ts";
import { table } from "./lib/report-table.ts";

class DryRunRollback extends Error {}

/** One organization's rewrite of one store: `orgId` null for the system agents. */
export interface DeclareSandboxRow {
  orgId: string | null;
  store: "package_versions" | "packages";
  rewritten: number;
  /** Targeted but left untouched: a shape the rewrite cannot merge into. */
  malformed: string[];
}

export async function runDeclareSandbox(options: {
  apply: boolean;
  out: (line: string) => void;
}): Promise<DeclareSandboxRow[]> {
  const { apply, out } = options;
  // Imported here: `@appstrate/db/client` opens its database on import, after the entry guard.
  const { db, toRows } = await import("@appstrate/db/client");
  // The boot guard's own predicate: what it counts is exactly what this script rewrites.
  const { PENDING_DATA_SCRIPTS, SANDBOX_DECLARATION } =
    await import("../../apps/api/src/lib/boot-guards/pending-data-scripts.ts");
  const { id, range } = SANDBOX_DECLARATION;
  const { scope, name } = parseScopedName(id)!;
  out(await describeDatabaseTarget());

  /** The manifest is an object, and every object the rewrite merges into is one, or absent. */
  const wellFormed = (m: SQL): SQL =>
    sql.join(
      [
        sql`jsonb_typeof(${m}) = 'object'`,
        ...[
          sql`${m} -> 'dependencies'`,
          sql`${m} -> 'dependencies' -> 'integrations'`,
          sql`${m} -> 'integrations_configuration'`,
          sql`${m} -> 'integrations_configuration' -> ${id}::text`,
        ].map((path) => sql`jsonb_typeof(COALESCE(${path}, '{}'::jsonb)) = 'object'`),
      ],
      sql` AND `,
    );

  /** The rewritten manifest, steps 1 and 2 of the header. */
  const declared = (m: SQL): SQL => sql`${m} || jsonb_build_object(
      'dependencies',
      COALESCE(${m} -> 'dependencies', '{}'::jsonb) || jsonb_build_object(
        'integrations',
        COALESCE(${m} -> 'dependencies' -> 'integrations', '{}'::jsonb) || jsonb_build_object(
          ${id}::text,
          CASE WHEN jsonb_typeof(${m} -> 'dependencies' -> 'integrations' -> ${id}::text) = 'string'
               THEN ${m} -> 'dependencies' -> 'integrations' -> ${id}::text
               ELSE to_jsonb(${range}::text) END)),
      'integrations_configuration',
      COALESCE(${m} -> 'integrations_configuration', '{}'::jsonb) || jsonb_build_object(
        ${id}::text,
        COALESCE(${m} -> 'integrations_configuration' -> ${id}::text, '{}'::jsonb)
          || '{"required": true}'::jsonb))`;

  const versionTarget = SANDBOX_DECLARATION.undeclared("v.manifest");
  const draftTarget = SANDBOX_DECLARATION.undeclared("p.draft_manifest");
  const vm = sql.raw("v.manifest");
  const pm = sql.raw("p.draft_manifest");

  const result: DeclareSandboxRow[] = [];
  try {
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '5s'`);
      await tx.execute(sql`SET LOCAL statement_timeout = '300s'`);

      const orgIds = toRows<{ org_id: string | null }>(
        await tx.execute(sql`SELECT DISTINCT p.org_id FROM packages p
          WHERE ${draftTarget}
             OR EXISTS (SELECT 1 FROM package_versions v WHERE v.package_id = p.id AND ${versionTarget})
          ORDER BY p.org_id NULLS FIRST`),
      ).map((row) => row.org_id);

      for (const orgId of orgIds) {
        const inOrg = sql`p.org_id IS NOT DISTINCT FROM ${orgId}`;
        const labels = async (query: SQL) =>
          toRows<{ label: string }>(await tx.execute(query)).map((row) => row.label);
        const count = async (query: SQL) => toRows<{ n: number }>(await tx.execute(query))[0]!.n;

        const versionMalformed = await labels(sql`SELECT v.package_id || '@' || v.version AS label
          FROM package_versions v JOIN packages p ON p.id = v.package_id
          WHERE ${inOrg} AND ${versionTarget} AND NOT (${wellFormed(vm)}) ORDER BY 1`);
        const versionRewritten = await count(sql`WITH r AS (
            UPDATE package_versions v SET manifest = ${declared(vm)}
            FROM packages p
            WHERE p.id = v.package_id AND ${inOrg} AND ${versionTarget} AND ${wellFormed(vm)}
            RETURNING v.id, v.manifest -> 'dependencies' -> 'integrations' ->> ${id}::text AS range
          ), i AS (
            INSERT INTO package_version_dependencies
              (version_id, dep_scope, dep_name, dep_type, version_range)
            SELECT id, ${`@${scope}`}, ${name}, 'integration', range FROM r
            ON CONFLICT DO NOTHING
          )
          SELECT count(*)::int AS n FROM r`);

        const draftMalformed = await labels(sql`SELECT p.id || ' (draft)' AS label FROM packages p
          WHERE ${inOrg} AND ${draftTarget} AND NOT (${wellFormed(pm)}) ORDER BY 1`);
        const draftRewritten = await count(sql`WITH r AS (
            UPDATE packages p SET draft_manifest = ${declared(pm)}, lock_version = lock_version + 1
            WHERE ${inOrg} AND ${draftTarget} AND ${wellFormed(pm)}
            RETURNING 1
          )
          SELECT count(*)::int AS n FROM r`);

        result.push(
          {
            orgId,
            store: "package_versions",
            rewritten: versionRewritten,
            malformed: versionMalformed,
          },
          { orgId, store: "packages", rewritten: draftRewritten, malformed: draftMalformed },
        );
      }

      table(
        ["organization", "store", "rewritten", "malformed, left untouched"],
        result.map((row) => [
          row.orgId ?? "(system)",
          row.store,
          String(row.rewritten),
          String(row.malformed.length),
        ]),
      ).forEach(out);
      const malformed = result.flatMap((row) =>
        row.malformed.map((label) => `  ${row.orgId ?? "(system)"}: ${label}`),
      );
      if (malformed.length > 0) {
        out("malformed (fix by hand, then re-run):");
        malformed.forEach(out);
      }
      if (!apply) throw new DryRunRollback();
    });
  } catch (error) {
    if (!(error instanceof DryRunRollback)) throw error;
    out("0071: DRY RUN — rolled back, nothing written. Re-run with --apply to commit.");
    return result;
  }
  const left = await PENDING_DATA_SCRIPTS.find(
    (e) => e.script === "scripts/migration/0071-declare-sandbox.ts",
  )!.pending(db);
  out(`manifests left: ${left}`);
  if (left !== 0) throw new Error("manifests are left");
  out("0071: APPLIED — committed.");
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
    out(`0071 — ${apply ? "APPLY" : "DRY RUN"}`);
    await runDeclareSandbox({ apply, out });
    code = 0;
  } catch (error) {
    process.stdout.write(`0071: FAILED — ${getErrorMessage(error)}\n`);
  } finally {
    await closeDb?.();
  }
  process.exit(code);
}
