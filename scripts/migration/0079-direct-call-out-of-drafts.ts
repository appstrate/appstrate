#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0

/**
 * 0079 — no agent draft selects `call_integration_tool`. For an instance that ran a build of `main`
 * between two releases: no release offered an agent that tool. Run after `0078` and before the
 * platform serves: it refuses to boot while a draft names it (the `0079` entry of
 * `PENDING_DATA_SCRIPTS`, `apps/api/src/lib/boot-guards/pending-data-scripts.ts`). Why, and
 * rollback: scripts/migration/README.md, "0079".
 *
 *   set -a && . ./.env && set +a && bun scripts/migration/0079-direct-call-out-of-drafts.ts [--apply]
 *
 * Rewrites `packages.draft_manifest` alone, a personal assistant's included. A draft that selected
 * nothing else of `@appstrate/platform` declares the integration no more, since an empty selection
 * is refused at publishing. `lock_version` is incremented, as every draft write does, so an editor
 * tab opened before is refused its save. A published version is immutable and keeps the name: a run
 * of it goes without the tool.
 *
 * One transaction. Dry run by default (rolled back); `--apply` commits and exits 1 unless the boot
 * guard's count is then 0; a second `--apply` writes nothing. Targets `DATABASE_URL` or
 * `PGLITE_DATA_DIR`, exits 2 with neither (`lib/database-target.ts`).
 */

import { parseArgs } from "node:util";
import { sql } from "drizzle-orm";
import { getErrorMessage } from "@appstrate/core/errors";
import { describeDatabaseTarget, exitUnlessDatabaseNamed } from "./lib/database-target.ts";
import { table } from "./lib/report-table.ts";

class DryRunRollback extends Error {}

/** One draft rewritten; `orgId` is null for a system agent. */
export interface RewrittenDraft {
  orgId: string | null;
  packageId: string;
}

export async function runDirectCallOutOfDrafts(options: {
  apply: boolean;
  out: (line: string) => void;
}): Promise<RewrittenDraft[]> {
  const { apply, out } = options;
  // Imported here: `@appstrate/db/client` opens its database on import, after the entry guard.
  const { db, toRows } = await import("@appstrate/db/client");
  // The boot guard's own predicate: what it counts is exactly what this script rewrites.
  const { DIRECT_CALL_SELECTION, PENDING_DATA_SCRIPTS } =
    await import("../../apps/api/src/lib/boot-guards/pending-data-scripts.ts");
  const { integration, tool, drafts } = DIRECT_CALL_SELECTION;
  out(await describeDatabaseTarget());

  const configuration = sql`ARRAY['integrations_configuration', ${integration}::text]`;
  const tools = sql`(${configuration} || 'tools'::text)`;
  const kept = sql`((p.draft_manifest #> ${tools}) - ${tool}::text)`;

  let rewritten: RewrittenDraft[] = [];
  try {
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '5s'`);
      await tx.execute(sql`SET LOCAL statement_timeout = '300s'`);

      rewritten = toRows<{ org_id: string | null; id: string }>(
        await tx.execute(sql`WITH r AS (
            UPDATE packages p SET lock_version = p.lock_version + 1, draft_manifest =
              CASE WHEN jsonb_array_length(${kept}) > 0
                THEN jsonb_set(p.draft_manifest, ${tools}, ${kept})
                ELSE p.draft_manifest #- ${configuration}
                  #- ARRAY['dependencies', 'integrations', ${integration}::text]
              END
            WHERE ${drafts}
            RETURNING p.org_id, p.id
          )
          SELECT org_id, id FROM r ORDER BY org_id NULLS FIRST, id`),
      ).map((row) => ({ orgId: row.org_id, packageId: row.id }));

      table(
        ["organization", "draft rewritten"],
        rewritten.map((row) => [row.orgId ?? "(system)", row.packageId]),
      ).forEach(out);
      if (!apply) throw new DryRunRollback();
    });
  } catch (error) {
    if (!(error instanceof DryRunRollback)) throw error;
    out("0079: DRY RUN — rolled back, nothing written. Re-run with --apply to commit.");
    return rewritten;
  }
  const left = await PENDING_DATA_SCRIPTS.find(
    (e) => e.script === "scripts/migration/0079-direct-call-out-of-drafts.ts",
  )!.pending(db);
  out(`drafts left: ${left}`);
  if (left !== 0) throw new Error("drafts are left");
  out("0079: APPLIED — committed.");
  return rewritten;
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
    out(`0079 — ${apply ? "APPLY" : "DRY RUN"}`);
    await runDirectCallOutOfDrafts({ apply, out });
    code = 0;
  } catch (error) {
    process.stdout.write(`0079: FAILED — ${getErrorMessage(error)}\n`);
  } finally {
    await closeDb?.();
  }
  process.exit(code);
}
