#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0

/**
 * 0068 — recipients of a connection request who were already covered get their `fulfilled_at`:
 *
 *   set -a && . ./.env && set +a && \
 *     bun scripts/migration/0068-settle-connection-request-recipients.ts [--apply]
 *
 * A recipient's `fulfilled_at` is stored the moment one of their connections covers the request.
 * Recipients covered before the column existed hold NULL, so they read as `pending` and their scope
 * set cannot be deleted until this has run. Not a boot guard: run it after the release, while the
 * platform is live. For every organization that has connection requests it calls `settleRecipients`
 * (`apps/api/src/services/connection-requests.ts`), which writes `fulfilled_at` (and reads the
 * notice) only on recipients whose connection covers the request, one transaction per recipient.
 * Idempotent: a recipient already settled is not selected, and one still uncovered stays NULL.
 *
 * Dry run by default: prints the organizations and the recipients with `fulfilled_at IS NULL`
 * (`declined` ones counted apart), writes nothing; whether a recipient is covered is judged by
 * `--apply`. Counts UNMEASURED: rehearse on a restored dump and record them in the README's Log.
 * Exits 1 on failure (organizations already settled stay settled; re-run), 2 when no database is
 * named (`lib/database-target.ts`).
 */

import { parseArgs } from "node:util";
import { sql } from "drizzle-orm";
import { getErrorMessage } from "@appstrate/core/errors";
import { describeDatabaseTarget, exitUnlessDatabaseNamed } from "./lib/database-target.ts";

export interface SettledConnectionRequestRecipients {
  /** Organizations that hold at least one connection request. */
  orgs: number;
  /** Recipients with no stored cover (`fulfilled_at IS NULL`) before the run, declined or not. */
  unsettledBefore: number;
  /** Of those, the ones that also declined. */
  declinedBefore: number;
  /** Recipients still without a stored cover after `--apply`; `null` on a dry run. */
  unsettledAfter: number | null;
}

export async function runSettleConnectionRequestRecipients(options: {
  apply: boolean;
  out: (line: string) => void;
}): Promise<SettledConnectionRequestRecipients> {
  const { apply, out } = options;
  // Imported here: `@appstrate/db/client` opens its database on import, after the entry point's guard.
  const { db, toRows } = await import("@appstrate/db/client");
  const { settleRecipients } = await import("../../apps/api/src/services/connection-requests.ts");
  out(await describeDatabaseTarget());

  const orgs = toRows<{ org_id: string }>(
    await db.execute(sql`SELECT DISTINCT org_id FROM connection_requests ORDER BY org_id`),
  );
  const count = async (): Promise<{ unsettled: number; declined: number }> => {
    const [row] = toRows<{ unsettled: string; declined: string }>(
      await db.execute(sql`SELECT
          count(*) AS unsettled,
          count(*) FILTER (WHERE declined_at IS NOT NULL) AS declined
        FROM connection_request_recipients WHERE fulfilled_at IS NULL`),
    );
    return { unsettled: Number(row!.unsettled), declined: Number(row!.declined) };
  };

  const before = await count();
  out(`organizations with connection requests: ${orgs.length}`);
  out(
    `recipients without fulfilled_at: ${before.unsettled} (declined: ${before.declined}) — those covered by a connection are settled by --apply`,
  );
  const result: SettledConnectionRequestRecipients = {
    orgs: orgs.length,
    unsettledBefore: before.unsettled,
    declinedBefore: before.declined,
    unsettledAfter: null,
  };
  if (!apply) {
    out("0068: DRY RUN — nothing written. Re-run with --apply to commit.");
    return result;
  }

  for (const { org_id: orgId } of orgs) await settleRecipients({ orgId });
  const after = await count();
  result.unsettledAfter = after.unsettled;
  out(`recipients settled: ${before.unsettled - after.unsettled}`);
  out(`recipients still without fulfilled_at (not covered): ${after.unsettled}`);
  out("0068: APPLIED — committed.");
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
    out(`0068 — ${apply ? "APPLY" : "DRY RUN"}`);
    await runSettleConnectionRequestRecipients({ apply, out });
    code = 0;
  } catch (error) {
    process.stdout.write(
      `0068: FAILED (organizations already settled stay settled; re-run) — ${getErrorMessage(error)}\n`,
    );
  } finally {
    await closeDb?.();
  }
  process.exit(code);
}
