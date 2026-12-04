#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0

/**
 * 0068 — recipients of a connection request who were already covered get their `fulfilled_at`:
 *
 *   set -a && . ./.env && set +a && \
 *     bun scripts/migration/0068-settle-connection-request-recipients.ts [--apply]
 *
 * Recipients covered before the column existed hold NULL, so they read as `pending` and their scope
 * set cannot be deleted until this has run. Not a boot guard: run it after the release, while the
 * platform is live. For every organization that has connection requests it calls `settleRecipients`
 * (`apps/api/src/services/connection-requests.ts`), which settles only the recipients a connection
 * covers, one transaction each; a second run settles none. Dry run by default: prints the
 * recipients with `fulfilled_at IS NULL` and writes nothing. Counts UNMEASURED. Detail: `README.md`.
 */

import { parseArgs } from "node:util";
import { sql } from "drizzle-orm";
import { getErrorMessage } from "@appstrate/core/errors";
import { describeDatabaseTarget, exitUnlessDatabaseNamed } from "./lib/database-target.ts";

export async function runSettleConnectionRequestRecipients(options: {
  apply: boolean;
  out: (line: string) => void;
}) {
  const { apply, out } = options;
  // Imported here: `@appstrate/db/client` opens its database on import, after the entry point's guard.
  const { db, toRows } = await import("@appstrate/db/client");
  const { settleRecipients } = await import("../../apps/api/src/services/connection-requests.ts");
  out(await describeDatabaseTarget());

  const orgs = toRows<{ org_id: string }>(
    await db.execute(sql`SELECT DISTINCT org_id FROM connection_requests ORDER BY org_id`),
  );
  const count = async () => {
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
  const result = { orgs: orgs.length, unsettledBefore: before.unsettled };
  if (!apply) {
    out("0068: DRY RUN — nothing written. Re-run with --apply to commit.");
    return { ...result, unsettledAfter: null };
  }

  for (const { org_id: orgId } of orgs) await settleRecipients({ orgId });
  const after = await count();
  out(`recipients settled: ${before.unsettled - after.unsettled}`);
  out(`recipients still without fulfilled_at (not covered): ${after.unsettled}`);
  out("0068: APPLIED — committed.");
  return { ...result, unsettledAfter: after.unsettled };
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
