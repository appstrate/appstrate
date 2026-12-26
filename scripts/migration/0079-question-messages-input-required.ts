#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0

/**
 * 0079 — a chat message that ended on a question to the person has the status `input_required`
 * (#2865). Run after drizzle `0152` and script `0078`, the platform STOPPED: it refuses to boot
 * while one is stored as a success (the `0079` entry of `PENDING_DATA_SCRIPTS`,
 * `apps/api/src/lib/boot-guards/pending-data-scripts.ts`).
 *
 *   set -a && . ./.env && set +a && \
 *     bun scripts/migration/0079-question-messages-input-required.ts [--apply]
 *
 * A message whose last calls hold a question with no response, answered by the next message or not.
 * One that was stopped or failed keeps its status, as does every run that is no message.
 *
 * One transaction. Dry run by default (rolled back); `--apply` commits and exits 1 unless the boot
 * guard's count is then 0; a second `--apply` writes nothing. Targets `DATABASE_URL` or
 * `PGLITE_DATA_DIR`, exits 2 with neither (`lib/database-target.ts`).
 * Detail and rollback: scripts/migration/README.md, "0079".
 */

import { parseArgs } from "node:util";
import { sql } from "drizzle-orm";
import { getErrorMessage } from "@appstrate/core/errors";
import { describeDatabaseTarget, exitUnlessDatabaseNamed } from "./lib/database-target.ts";
import { table } from "./lib/report-table.ts";

const SCRIPT = "scripts/migration/0079-question-messages-input-required.ts";
const EARLIER = "scripts/migration/0078-chat-conversations-to-runs.ts";

class DryRunRollback extends Error {}

/** One organization's messages given the status. */
export interface QuestionMessagesRow {
  orgId: string;
  messages: number;
}

export async function runQuestionMessages(options: {
  apply: boolean;
  out: (line: string) => void;
}): Promise<QuestionMessagesRow[]> {
  const { apply, out } = options;
  // Imported here: `@appstrate/db/client` opens its database on import, after the entry guard.
  const { db, toRows } = await import("@appstrate/db/client");
  // The boot guard's own predicate: what it counts is exactly what this script writes.
  const { PENDING_DATA_SCRIPTS, QUESTION_STORED_AS_SUCCESS } =
    await import("../../apps/api/src/lib/boot-guards/pending-data-scripts.ts");
  const pendingOf = (script: string) =>
    PENDING_DATA_SCRIPTS.find((entry) => entry.script === script)!.pending(db);
  out(await describeDatabaseTarget());

  const [schema] = toRows<{ migrated: boolean }>(
    await db.execute(
      sql`SELECT 'input_required' = ANY(enum_range(NULL::run_status)::text[]) AS migrated`,
    ),
  );
  if (!schema!.migrated) {
    throw new Error("migration 0152 is not applied: run the migrations first");
  }
  const earlier = await pendingOf(EARLIER);
  if (earlier > 0) throw new Error(`run ${EARLIER} first: it has ${earlier} rows to fix`);

  let changed: QuestionMessagesRow[] = [];
  try {
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '5s'`);
      await tx.execute(sql`SET LOCAL statement_timeout = '300s'`);
      changed = toRows<QuestionMessagesRow>(
        await tx.execute(sql`WITH changed AS (
            UPDATE runs r SET status = 'input_required' WHERE ${QUESTION_STORED_AS_SUCCESS}
            RETURNING r.org_id
          )
          SELECT org_id AS "orgId", count(*)::int AS messages FROM changed
          GROUP BY org_id ORDER BY org_id`),
      );
      table(
        ["organization", "messages that ended on a question"],
        changed.map((row) => [row.orgId, String(row.messages)]),
      ).forEach(out);
      if (!apply) throw new DryRunRollback();
    });
  } catch (error) {
    if (!(error instanceof DryRunRollback)) throw error;
    out("0079: DRY RUN — rolled back, nothing written. Re-run with --apply to commit.");
    return changed;
  }
  const left = await pendingOf(SCRIPT);
  if (left !== 0) throw new Error(`${left} messages that ended on a question are left`);
  out("0079: APPLIED — committed.");
  return changed;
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
    await runQuestionMessages({ apply, out });
    code = 0;
  } catch (error) {
    process.stdout.write(`0079: FAILED — ${getErrorMessage(error)}\n`);
  } finally {
    await closeDb?.();
  }
  process.exit(code);
}
