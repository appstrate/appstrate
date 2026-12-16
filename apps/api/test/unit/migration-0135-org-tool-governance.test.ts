// SPDX-License-Identifier: Apache-2.0

/**
 * `0135_org_tool_governance.sql` on the chain through `0134`. It refuses (and applies nothing)
 * while a space tool approval remains or two unread review notices of one recipient name the same
 * integration; script `0073` (its `--apply` path, run here through its exported function)
 * deletes both, keeping the organization's approvals and the newest notice. Applied, approvals are the organization's alone (one per fingerprint), the notice index
 * no longer keys on the space, and `org_package_settings.tool_admission` takes only the rule's
 * values.
 */

import { expect, it } from "bun:test";
import type { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { journalPGlite } from "../helpers/journal.ts";
import {
  pendingOrgToolApprovals,
  runOrgToolApprovals,
} from "../../../../scripts/migration/0073-org-tool-approvals.ts";

const FLOOR = "0134_drop_oauth_client_space_id";
const read = (path: string) => Bun.file(new URL(path, import.meta.url)).text();
const migration = async () =>
  (await read("../../../../packages/db/drizzle/0135_org_tool_governance.sql")).replaceAll(
    "--> statement-breakpoint",
    "",
  );
/** Script `0073` against `pg`, as `bun scripts/migration/0073-org-tool-approvals.ts [--apply]`. */
async function script(pg: PGlite, apply: boolean): Promise<string[]> {
  const lines: string[] = [];
  await runOrgToolApprovals({ database: drizzle(pg), apply, out: (line) => lines.push(line) });
  return lines;
}

const org = "01350000-0000-4000-a000-000000000001";
const PKG = "@test/files-0135";
const SEED = `
  INSERT INTO organizations (id, name, slug) VALUES ('${org}', 'Fixtures', 'fixtures');
  INSERT INTO spaces (id, org_id, name, is_default) VALUES
    ('spc_0135a', '${org}', 'Home', true), ('spc_0135b', '${org}', 'Team', false);
  INSERT INTO packages (id, type) VALUES ('${PKG}', 'integration'), ('@test/other-0135', 'integration');
  INSERT INTO integration_tool_approvals (org_id, space_id, package_id, tool_name, fingerprint, definition)
  VALUES
    ('${org}', NULL, '${PKG}', 'write_file', 'org-fp', '{}'),
    ('${org}', 'spc_0135a', '${PKG}', 'write_file', 'space-fp', '{}'),
    ('${org}', 'spc_0135b', '${PKG}', 'delete_file', 'space-fp', '{}');
  INSERT INTO notifications (org_id, space_id, recipient_type, recipient_id, type, payload, created_at, read_at)
  VALUES
    ('${org}', 'spc_0135a', 'user', 'u1', 'integration_tools_review', '{"packageId":"${PKG}"}', now() - interval '2 hours', NULL),
    ('${org}', 'spc_0135b', 'user', 'u1', 'integration_tools_review', '{"packageId":"${PKG}"}', now() - interval '1 hour', NULL),
    ('${org}', 'spc_0135b', 'user', 'u1', 'integration_tools_review', '{"packageId":"${PKG}"}', now() - interval '3 hours', now()),
    ('${org}', 'spc_0135a', 'user', 'u1', 'integration_tools_review', '{"packageId":"@test/other-0135"}', now(), NULL),
    ('${org}', 'spc_0135a', 'user', 'u2', 'integration_tools_review', '{"packageId":"${PKG}"}', now(), NULL);`;

async function atFloor(run: (pg: PGlite, sql: string) => Promise<void>) {
  const pg = await journalPGlite({ through: FLOOR });
  try {
    await pg.exec(SEED);
    await run(pg, await migration());
  } finally {
    await pg.close();
  }
}
const apply = (pg: PGlite, sql: string) => pg.transaction((tx) => tx.exec(sql));
const approvalColumns = async (pg: PGlite) =>
  (
    await pg.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_name = 'integration_tool_approvals' AND column_name = 'space_id'`,
    )
  ).rows;

it("refuses to apply while a space approval or a duplicate unread notice remains, naming script 0073", () =>
  atFloor(async (pg, sql) => {
    const refused = apply(pg, sql);
    await expect(refused).rejects.toThrow(
      "2 space tool approval(s) and 1 duplicate unread tool review notice(s) remain",
    );
    await expect(refused).rejects.toThrow(
      "run scripts/migration/0073-org-tool-approvals.ts --apply with this release",
    );
    expect(await approvalColumns(pg)).toEqual([{ column_name: "space_id" }]);
  }));

it("applies once script 0073 deleted the space approvals and kept the newest notice", () =>
  atFloor(async (pg, sql) => {
    // A dry run reports what `0135` refuses on, and writes nothing.
    expect(await script(pg, false)).toEqual([
      "space tool approvals: 2, duplicate unread tool review notices: 1",
      "0073: DRY RUN — nothing written. Re-run with --apply to commit.",
    ]);
    expect(await pendingOrgToolApprovals(drizzle(pg))).toEqual({
      spaceApprovals: 2,
      duplicateNotices: 1,
    });
    expect(await script(pg, true)).toEqual([
      "deleted — space tool approvals: 2, duplicate unread tool review notices: 1",
      "left — space tool approvals: 0, duplicate unread tool review notices: 0",
      "0073: APPLIED — committed.",
    ]);
    // Idempotent: a second run finds nothing to delete.
    expect((await script(pg, true))[0]).toBe(
      "deleted — space tool approvals: 0, duplicate unread tool review notices: 0",
    );
    await apply(pg, sql);

    expect(await approvalColumns(pg)).toEqual([]);
    expect(
      (await pg.query(`SELECT tool_name, fingerprint FROM integration_tool_approvals`)).rows,
    ).toEqual([{ tool_name: "write_file", fingerprint: "org-fp" }]);
    expect(
      (
        await pg.query(
          `SELECT space_id, recipient_id, payload->>'packageId' AS package, read_at IS NOT NULL AS read
           FROM notifications ORDER BY recipient_id, package, space_id, read`,
        )
      ).rows,
    ).toEqual([
      { space_id: "spc_0135b", recipient_id: "u1", package: PKG, read: false },
      { space_id: "spc_0135b", recipient_id: "u1", package: PKG, read: true },
      { space_id: "spc_0135a", recipient_id: "u1", package: "@test/other-0135", read: false },
      { space_id: "spc_0135a", recipient_id: "u2", package: PKG, read: false },
    ]);

    // One approval per (org, package, tool, fingerprint).
    await expect(
      pg.exec(
        `INSERT INTO integration_tool_approvals (org_id, package_id, tool_name, fingerprint, definition)
         VALUES ('${org}', '${PKG}', 'write_file', 'org-fp', '{}')`,
      ),
    ).rejects.toThrow("uq_integration_tool_approvals");
    // One unread notice per (recipient, integration), whatever the space.
    await expect(
      pg.exec(
        `INSERT INTO notifications (org_id, space_id, recipient_type, recipient_id, type, payload)
         VALUES ('${org}', 'spc_0135a', 'user', 'u1', 'integration_tools_review', '{"packageId":"${PKG}"}')`,
      ),
    ).rejects.toThrow("uq_notifications_tools_review_unread");

    // The rule: NULL (review) or one of its values.
    await pg.exec(
      `INSERT INTO org_package_settings (org_id, package_id) VALUES ('${org}', '${PKG}');
       UPDATE org_package_settings SET tool_admission = 'read_only'`,
    );
    await expect(
      pg.exec(`UPDATE org_package_settings SET tool_admission = 'sometimes'`),
    ).rejects.toThrow("org_package_settings_tool_admission_valid");
  }));
