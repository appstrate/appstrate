// SPDX-License-Identifier: Apache-2.0

/**
 * Script `0076` against the test database: every member without a live personal space gets one, an
 * orphaned one is taken back with its id, the spaces already there and the users who are no member
 * are left alone, and the boot guard counts exactly what the script provisions.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { sql } from "drizzle-orm";
import { db, toRows } from "@appstrate/db/client";
import { runProvisionPersonalSpaces } from "../migration/0076-provision-personal-spaces.ts";
import {
  assertNoPendingDataScripts,
  PENDING_DATA_SCRIPTS,
} from "../../apps/api/src/lib/boot-guards/pending-data-scripts.ts";
import { truncateAll } from "../../apps/api/test/helpers/db.ts";

const ENTRY = PENDING_DATA_SCRIPTS.find(
  (e) => e.script === "scripts/migration/0076-provision-personal-spaces.ts",
)!;
const ORG_A = "e0000000-0000-4000-8000-000000000076";
const ORG_B = "e0000000-0000-4000-8000-000000000077";

const lines: string[] = [];
const run = (apply: boolean) => runProvisionPersonalSpaces({ apply, out: (l) => lines.push(l) });
const pending = () => ENTRY.pending(db);
const personal = async () =>
  toRows<{ id: string; org_id: string; owner: string; live: boolean; visibility: string }>(
    await db.execute(sql`SELECT id, org_id, owner_user_id AS owner, orphaned_at IS NULL AS live,
      visibility FROM spaces WHERE owner_user_id IS NOT NULL ORDER BY org_id, owner_user_id`),
  );

describe("0076 — a personal space for every member", () => {
  beforeEach(async () => {
    await truncateAll();
    lines.length = 0;
    // u1 has none anywhere, u2 has a live one in A, u3 an orphaned one in A, u4 is no member.
    const fixture = `
      INSERT INTO "user" (id, name, email) VALUES ('u1', '1', 'u1@test.local'),
        ('u2', '2', 'u2@test.local'), ('u3', '3', 'u3@test.local'), ('u4', '4', 'u4@test.local');
      INSERT INTO organizations (id, name, slug) VALUES ('${ORG_A}', 'A', 'mig0076a'), ('${ORG_B}', 'B', 'mig0076b');
      INSERT INTO org_members (org_id, user_id, role) VALUES ('${ORG_A}', 'u1', 'owner'),
        ('${ORG_A}', 'u2', 'member'), ('${ORG_A}', 'u3', 'member'), ('${ORG_B}', 'u1', 'member');
      INSERT INTO spaces (id, org_id, name, visibility, owner_user_id, orphaned_at) VALUES
        ('spc_0076_live', '${ORG_A}', 'Mon espace', 'private', 'u2', NULL),
        ('spc_0076_orphan', '${ORG_A}', 'Mon espace', 'private', 'u3', now()),
        ('spc_0076_left', '${ORG_A}', 'Mon espace', 'private', 'u4', now())`;
    for (const statement of fixture.split(";")) await db.execute(sql.raw(statement));
  });

  it("a dry run reports per organization and writes nothing, and the boot is refused", async () => {
    const before = await personal();
    expect(await run(false)).toEqual([
      { orgId: ORG_A, provisioned: 2 },
      { orgId: ORG_B, provisioned: 1 },
    ]);
    expect(lines.at(-1)).toContain("DRY RUN");
    expect(await personal()).toEqual(before);
    await expect(assertNoPendingDataScripts(null, [ENTRY])).rejects.toThrow(/: 3 pending/);
  });

  it("provisions each missing space, takes an orphaned one back, and a second run writes nothing", async () => {
    await run(true);
    expect(await pending()).toBe(0);
    const spaces = await personal();
    expect(spaces.map(({ org_id, owner, live }) => ({ org_id, owner, live }))).toEqual([
      { org_id: ORG_A, owner: "u1", live: true },
      { org_id: ORG_A, owner: "u2", live: true },
      { org_id: ORG_A, owner: "u3", live: true },
      { org_id: ORG_A, owner: "u4", live: false },
      { org_id: ORG_B, owner: "u1", live: true },
    ]);
    expect(spaces.every((space) => space.visibility === "private")).toBe(true);
    expect(spaces.slice(1, 4).map((space) => space.id)).toEqual([
      "spc_0076_live",
      "spc_0076_orphan",
      "spc_0076_left",
    ]);

    expect(await run(true)).toEqual([]);
    expect(await personal()).toEqual(spaces);
  });
});
