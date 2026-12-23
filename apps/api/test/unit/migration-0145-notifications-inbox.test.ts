// SPDX-License-Identifier: Apache-2.0

/**
 * `0145_notifications_inbox.sql` on the chain through `0144`: it applies over several unread failure
 * notices of one agent, which carry no count, and from then on holds one unread notice that carries
 * one per (recipient, space, agent), and one unread tools review per organization.
 */

import { expect, it } from "bun:test";
import { journalPGlite } from "../helpers/journal.ts";

const FLOOR = "0144_run_tool_call_count";
const org = "01450000-0000-4000-a000-000000000001";
const org2 = "01450000-0000-4000-a000-000000000002";
const failure = (user: string, payload: Record<string, unknown>) =>
  `INSERT INTO notifications (org_id, space_id, recipient_type, recipient_id, type, payload)
   VALUES ('${org}', 'spc_0145', 'user', '${user}', 'run_failed', '${JSON.stringify(payload)}');`;

const review = (orgId: string, spaceId: string) =>
  `INSERT INTO notifications (org_id, space_id, recipient_type, recipient_id, type, payload)
   VALUES ('${orgId}', '${spaceId}', 'user', 'u1', 'integration_tools_review', '{"packageId":"@sys/files"}');`;

it("applies over unread failures without a count, then allows one unread count per agent and one review per organization", async () => {
  const sql = await Bun.file(
    new URL("../../../../packages/db/drizzle/0145_notifications_inbox.sql", import.meta.url),
  ).text();
  const pg = await journalPGlite({ through: FLOOR });
  try {
    const old = { packageId: "@test/agent", agent_name: null, status: "failed" };
    await pg.exec(
      `INSERT INTO organizations (id, name, slug) VALUES ('${org}', 'Fixtures', 'fixtures'), ('${org2}', 'Second', 'second');
       INSERT INTO spaces (id, org_id, name, is_default) VALUES
         ('spc_0145', '${org}', 'Home', true), ('spc_0145b', '${org2}', 'Home', true);
       ${failure("u1", old)} ${failure("u1", old)} ${review(org, "spc_0145")}`,
    );

    await pg.transaction((tx) => tx.exec(sql.replaceAll("--> statement-breakpoint", "")));

    const counted = { ...old, failures: 1 };
    await pg.exec(failure("u1", counted));
    await pg.exec(failure("u2", counted));
    await pg.exec(failure("u1", { ...counted, packageId: null }).repeat(2));
    await expect(pg.exec(failure("u1", counted))).rejects.toThrow(
      "uq_notifications_run_failed_unread",
    );
    await pg.exec(review(org2, "spc_0145b"));
    await expect(pg.exec(review(org, "spc_0145"))).rejects.toThrow(
      "uq_notifications_tools_review_unread",
    );
    await pg.exec(`UPDATE notifications SET read_at = now()`);
    await pg.exec(failure("u1", counted));
  } finally {
    await pg.close();
  }
});
