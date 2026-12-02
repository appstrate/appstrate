#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0

/**
 * 0063 — every stored organization integration manifest moves `auths.<key>.default_scopes` to
 * `auths.<key>.required_scopes` (#2499):
 *
 *   set -a && . ./.env && set +a && bun scripts/migration/0063-rename-default-scopes.ts [--apply]
 *
 * Run in the release window, before the app starts (backup first): the release refuses to boot
 * while a row remains (`PENDING_DATA_SCRIPTS`). Nothing reads `default_scopes`, so a connection on
 * such an auth would be requested without the scopes the field listed, and the next save of the
 * draft is refused (`findRetiredDefaultScopes`). Dry run by default (rolled back); `--apply`
 * commits. One transaction. Targets `DATABASE_URL` or `PGLITE_DATA_DIR`, exits 2 with neither
 * (`lib/database-target.ts`).
 *
 * In `packages.draft_manifest` and `package_versions.manifest` of every integration that is not a
 * system package (the image ships those already migrated), each auth carrying `default_scopes`
 * loses the key and gains its list in `required_scopes`, after the scopes that field already
 * holds, so a connection requested for no agent keeps asking for what it asked. A
 * `default_scopes` that is empty or not a list is dropped. A rewritten draft's `lock_version` is
 * incremented, as every draft write does, so an editor tab opened before the window is refused
 * instead of writing the old manifest back.
 *
 * The archive of a published version is not rewritten: restore and fork read
 * `package_versions.manifest`, never the archive's copy. Re-running the script is a no-op. Exit 0
 * on success, 1 on a failure (nothing committed), 2 on a refused invocation.
 */

import { parseArgs } from "node:util";
import { getErrorMessage } from "@appstrate/core/errors";
import { describeDatabaseTarget, exitUnlessDatabaseNamed } from "./lib/database-target.ts";

class DryRunRollback extends Error {}

/** The two stores of an integration manifest, and what else a rewrite of each sets. */
const STORES = [
  {
    table: "package_versions",
    column: "manifest",
    rowLabel: `s.package_id || '@' || s.version`,
    packageId: "s.package_id",
    alsoSet: "",
  },
  {
    table: "packages",
    column: "draft_manifest",
    rowLabel: `s.id || ' (draft)'`,
    packageId: "s.id",
    alsoSet: ", lock_version = lock_version + 1",
  },
] as const;

type Store = (typeof STORES)[number];

/** `m` (a jsonb column) has an auth carrying `default_scopes`. */
const carriesDefaultScopes = (m: string): string =>
  `(jsonb_typeof(${m} -> 'auths') = 'object' AND EXISTS (
     SELECT 1 FROM jsonb_each(${m} -> 'auths') AS a(key, auth)
      WHERE jsonb_typeof(auth) = 'object' AND auth ? 'default_scopes'))`;

/** `auth -> key` when it is an array, else an empty one. */
const listOf = (key: string): string =>
  `CASE WHEN jsonb_typeof(auth -> '${key}') = 'array' THEN auth -> '${key}' ELSE '[]'::jsonb END`;

/** One auth without `default_scopes`, its list added to `required_scopes` (the latter first). */
const RENAMED_AUTH = `CASE
    WHEN jsonb_typeof(auth) <> 'object' OR NOT auth ? 'default_scopes' THEN auth
    WHEN jsonb_typeof(auth -> 'default_scopes') <> 'array'
      OR jsonb_array_length(auth -> 'default_scopes') = 0 THEN auth - 'default_scopes'
    ELSE (auth - 'default_scopes') || jsonb_build_object('required_scopes', (
      SELECT jsonb_agg(scope ORDER BY first) FROM (
        SELECT scope, min(ord) AS first
          FROM jsonb_array_elements((${listOf("required_scopes")}) || (${listOf("default_scopes")}))
               WITH ORDINALITY AS s(scope, ord)
         GROUP BY scope) AS merged))
  END`;

/** `m` with every auth renamed. */
export const withRequiredScopes = (m: string): string =>
  `jsonb_set(${m}, '{auths}', (
     SELECT jsonb_object_agg(key, ${RENAMED_AUTH}) FROM jsonb_each(${m} -> 'auths') AS a(key, auth)))`;

/** The rows of `store` the script rewrites: organization integrations carrying the field. */
const toRewrite = (store: Store): string =>
  `${carriesDefaultScopes(`s.${store.column}`)} AND EXISTS (
     SELECT 1 FROM packages p
      WHERE p.id = ${store.packageId} AND p.type = 'integration' AND p.source <> 'system')`;

export async function runRenameDefaultScopes(options: {
  apply: boolean;
  out: (line: string) => void;
}): Promise<Record<Store["table"], string[]>> {
  const { apply, out } = options;
  // Imported here: `@appstrate/db/client` opens its database on import, after the entry point's guard.
  const { db, toRows } = await import("@appstrate/db/client");
  out(await describeDatabaseTarget());
  const result = {} as Record<Store["table"], string[]>;
  let committed = false;
  try {
    await db.transaction(async (tx) => {
      await tx.execute("SET LOCAL lock_timeout = '5s'");
      await tx.execute("SET LOCAL statement_timeout = '300s'");
      for (const store of STORES) {
        const m = store.column;
        result[store.table] = toRows<{ label: string }>(
          await tx.execute(`WITH r AS (UPDATE ${store.table} AS s
              SET ${m} = ${withRequiredScopes(`s.${m}`)}${store.alsoSet}
              WHERE ${toRewrite(store)}
              RETURNING ${store.rowLabel} AS label)
            SELECT label FROM r ORDER BY 1`),
        ).map((row) => row.label);
        out(`${store.table}: ${result[store.table].length} rewritten`);
        result[store.table].forEach((label) => out(`  ${label}`));
      }
      if (!apply) throw new DryRunRollback();
    });
    committed = true;
  } catch (error) {
    if (!(error instanceof DryRunRollback)) throw error;
  }
  out(
    committed
      ? "0063: APPLIED — committed."
      : "0063: DRY RUN — rolled back, nothing written. Re-run with --apply to commit.",
  );
  return result;
}

const USAGE = "usage: bun scripts/migration/0063-rename-default-scopes.ts [--apply]";

/** `--apply`, or why the invocation is refused. */
export function parseArguments(argv: string[]): { apply: boolean } | { refusal: string } {
  try {
    const { values } = parseArgs({ args: argv, options: { apply: { type: "boolean" } } });
    return { apply: values.apply === true };
  } catch (error) {
    return { refusal: getErrorMessage(error) };
  }
}

if (import.meta.main) {
  const args = parseArguments(process.argv.slice(2));
  if ("refusal" in args) {
    process.stdout.write(`${args.refusal} — ${USAGE}\n`);
    process.exit(2);
  }
  exitUnlessDatabaseNamed();
  let code = 0;
  let closeDb: (() => Promise<void>) | undefined;
  try {
    ({ closeDb } = await import("@appstrate/db/client"));
    const out = (line: string) => process.stdout.write(`${line}\n`);
    out(`0063 — ${args.apply ? "APPLY" : "DRY RUN"}`);
    await runRenameDefaultScopes({ apply: args.apply, out });
  } catch (failure) {
    code = 1;
    process.stdout.write(`0063: FAILED, nothing committed — ${getErrorMessage(failure)}\n`);
  } finally {
    await closeDb?.();
  }
  process.exit(code);
}
