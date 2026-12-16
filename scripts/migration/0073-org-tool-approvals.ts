#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0

/**
 * 0073 — the organization alone approves an integration's tools (#2695). Run with the release's
 * image, app stopped, BEFORE drizzle `0135_org_tool_governance`, which refuses to apply while
 * either row below remains and drops the column this script reads:
 *
 *   set -a && . ./.env && set +a && \
 *     bun scripts/migration/0073-org-tool-approvals.ts [--apply]
 *
 * 1. Deletes every space approval (`integration_tool_approvals.space_id IS NOT NULL`). Its tool
 *    falls back to waiting for the organization's review (fail closed); the organization's own
 *    approvals are untouched.
 * 2. Deletes the unread `integration_tools_review` notices that repeat another unread one of the
 *    same recipient and integration (one was written per space), keeping the newest: `0135`
 *    rebuilds the one-unread-notice index without the space.
 *
 * Dry run by default (prints both counts); `--apply` deletes both in one transaction and exits 1
 * unless none is left; a second run finds nothing. Raw SQL throughout: the drizzle schema no
 * longer declares `space_id`. Rows: UNMEASURED. Detail: `README.md`.
 */

import { parseArgs } from "node:util";
import { sql, type SQL } from "drizzle-orm";
import { getErrorMessage } from "@appstrate/core/errors";
import { describeDatabaseTarget, exitUnlessDatabaseNamed } from "./lib/database-target.ts";

interface Executor {
  execute(query: SQL): PromiseLike<unknown>;
}

/** The database the script reads and writes: `@appstrate/db/client`'s `db`, or a test's. */
export interface OrgToolApprovalsDatabase extends Executor {
  transaction<T>(run: (tx: Executor) => Promise<T>): Promise<T>;
}

export type OrgToolApprovalCounts = { spaceApprovals: number; duplicateNotices: number };

const SPACE_APPROVALS = sql`integration_tool_approvals WHERE space_id IS NOT NULL`;

/** Every unread review notice but the newest of its recipient and integration. */
const DUPLICATE_NOTICE_IDS = sql`
  SELECT id FROM (
    SELECT id,
      row_number() OVER (
        PARTITION BY recipient_type, recipient_id, payload ->> 'packageId'
        ORDER BY created_at DESC, id DESC
      ) AS rank
    FROM notifications
    WHERE type = 'integration_tools_review' AND read_at IS NULL
  ) ranked
  WHERE rank > 1`;

async function count(database: Executor, query: SQL): Promise<number> {
  // Imported here: `@appstrate/db/client` opens its database on import, after the entry point's guard.
  const { toRows } = await import("@appstrate/db/client");
  const [row] = toRows<{ n: number }>(await database.execute(query));
  return row?.n ?? 0;
}

/** Rows `0135` refuses on: what a dry run reports and what must be 0 after `--apply`. */
export async function pendingOrgToolApprovals(database: Executor): Promise<OrgToolApprovalCounts> {
  return {
    spaceApprovals: await count(database, sql`SELECT count(*)::int AS n FROM ${SPACE_APPROVALS}`),
    duplicateNotices: await count(
      database,
      sql`SELECT count(*)::int AS n FROM (${DUPLICATE_NOTICE_IDS}) duplicates`,
    ),
  };
}

/** Deletes both in one transaction; returns what it deleted. */
export function deleteOrgToolApprovalResidue(
  database: OrgToolApprovalsDatabase,
): Promise<OrgToolApprovalCounts> {
  return database.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL lock_timeout = '3s'`);
    await tx.execute(sql`SET LOCAL statement_timeout = '60s'`);
    return {
      spaceApprovals: await count(
        tx,
        sql`WITH removed AS (DELETE FROM ${SPACE_APPROVALS} RETURNING 1)
          SELECT count(*)::int AS n FROM removed`,
      ),
      duplicateNotices: await count(
        tx,
        sql`WITH removed AS (
            DELETE FROM notifications WHERE id IN (${DUPLICATE_NOTICE_IDS}) RETURNING 1
          )
          SELECT count(*)::int AS n FROM removed`,
      ),
    };
  });
}

const describe = (c: OrgToolApprovalCounts) =>
  `space tool approvals: ${c.spaceApprovals}, duplicate unread tool review notices: ${c.duplicateNotices}`;

export async function runOrgToolApprovals(options: {
  database: OrgToolApprovalsDatabase;
  apply: boolean;
  out: (line: string) => void;
}): Promise<void> {
  const { database, apply, out } = options;
  if (!apply) {
    out(describe(await pendingOrgToolApprovals(database)));
    out("0073: DRY RUN — nothing written. Re-run with --apply to commit.");
    return;
  }
  out(`deleted — ${describe(await deleteOrgToolApprovalResidue(database))}`);
  const left = await pendingOrgToolApprovals(database);
  out(`left — ${describe(left)}`);
  if (left.spaceApprovals !== 0 || left.duplicateNotices !== 0) {
    throw new Error("space tool approvals or duplicate review notices are left after --apply");
  }
  out("0073: APPLIED — committed.");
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
    const client = await import("@appstrate/db/client");
    closeDb = client.closeDb;
    const out = (line: string) => process.stdout.write(`${line}\n`);
    out(`0073 — ${apply ? "APPLY" : "DRY RUN"}`);
    out(await describeDatabaseTarget());
    await runOrgToolApprovals({ database: client.db, apply, out });
    code = 0;
  } catch (error) {
    process.stdout.write(
      `0073: FAILED (one transaction: nothing committed unless APPLIED was printed) — ${getErrorMessage(error)}\n`,
    );
  } finally {
    await closeDb?.();
  }
  process.exit(code);
}
