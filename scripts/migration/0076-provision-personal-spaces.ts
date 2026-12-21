#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0

/**
 * 0076 — every organization member has their personal space. Run before the release first serves
 * (`pg_dump` first): it refuses to boot while a member has none (the `0076` entry of
 * `PENDING_DATA_SCRIPTS`, `apps/api/src/lib/boot-guards/pending-data-scripts.ts`). Why, and
 * rollback: scripts/migration/README.md, "0076".
 *
 *   set -a && . ./.env && set +a && bun scripts/migration/0076-provision-personal-spaces.ts [--apply]
 *
 * Every membership write provisions the member's personal space in its own transaction; a member
 * older than that feature has one only if `GET /api/spaces` created it, which it no longer does.
 * The script provisions each missing one as a membership write does (`ensurePersonalSpace`), an
 * orphaned space of the same member taken back with its content.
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

/** One organization's members given their personal space. */
export interface ProvisionedSpacesRow {
  orgId: string;
  provisioned: number;
}

export async function runProvisionPersonalSpaces(options: {
  apply: boolean;
  out: (line: string) => void;
}): Promise<ProvisionedSpacesRow[]> {
  const { apply, out } = options;
  // Imported here: `@appstrate/db/client` opens its database on import, after the entry guard.
  const { db, toRows } = await import("@appstrate/db/client");
  const { ensurePersonalSpace } = await import("@appstrate/db/provision-org");
  // The boot guard's own predicate: what it counts is exactly what this script provisions.
  const { MISSING_PERSONAL_SPACE, PENDING_DATA_SCRIPTS } =
    await import("../../apps/api/src/lib/boot-guards/pending-data-scripts.ts");
  out(await describeDatabaseTarget());

  const provisioned = new Map<string, number>();
  const result = () => [...provisioned].map(([orgId, n]) => ({ orgId, provisioned: n }));
  try {
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '5s'`);
      await tx.execute(sql`SET LOCAL statement_timeout = '300s'`);

      const members = toRows<{ org_id: string; user_id: string }>(
        await tx.execute(sql`SELECT m.org_id, m.user_id FROM org_members m
          WHERE ${MISSING_PERSONAL_SPACE} ORDER BY m.org_id, m.user_id`),
      );
      for (const { org_id, user_id } of members) {
        // Null: the member was removed since the read, and needs none.
        if (await ensurePersonalSpace(tx, org_id, user_id)) {
          provisioned.set(org_id, (provisioned.get(org_id) ?? 0) + 1);
        }
      }

      table(
        ["organization", "personal spaces provisioned"],
        result().map((row) => [row.orgId, String(row.provisioned)]),
      ).forEach(out);
      if (!apply) throw new DryRunRollback();
    });
  } catch (error) {
    if (!(error instanceof DryRunRollback)) throw error;
    out("0076: DRY RUN — rolled back, nothing written. Re-run with --apply to commit.");
    return result();
  }
  const left = await PENDING_DATA_SCRIPTS.find(
    (e) => e.script === "scripts/migration/0076-provision-personal-spaces.ts",
  )!.pending(db);
  out(`members without a personal space: ${left}`);
  if (left !== 0) throw new Error("members without a personal space are left");
  out("0076: APPLIED — committed.");
  return result();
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
    out(`0076 — ${apply ? "APPLY" : "DRY RUN"}`);
    await runProvisionPersonalSpaces({ apply, out });
    code = 0;
  } catch (error) {
    process.stdout.write(`0076: FAILED — ${getErrorMessage(error)}\n`);
  } finally {
    await closeDb?.();
  }
  process.exit(code);
}
