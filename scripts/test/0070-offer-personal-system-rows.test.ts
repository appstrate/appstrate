// SPDX-License-Identifier: Apache-2.0

/**
 * Script `0070` against the test database (drizzle `0128` applied): a system integration switched
 * on in a personal space with no offer is offered to every personal space and kept, a switched-off
 * one nothing reaches is deleted, the other unflagged rows are flagged, and the boot guard clears.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { sql } from "drizzle-orm";
import { db, toRows } from "@appstrate/db/client";
import { runOfferPersonalSystemRows } from "../migration/0070-offer-personal-system-rows.ts";
import {
  assertNoPendingDataScripts,
  PENDING_DATA_SCRIPTS,
} from "../../apps/api/src/lib/boot-guards/pending-data-scripts.ts";
import { isPackageActiveHere } from "../../apps/api/src/services/space-packages.ts";
import { truncateAll } from "../../apps/api/test/helpers/db.ts";

const ENTRY = PENDING_DATA_SCRIPTS.find((e) => e.after === "0128")!;
const ORG = "e0000000-0000-4000-8000-000000000070";
const OWNER = "usr_0070_owner";
const MEMBER = "usr_0070_member";
const GUEST = "usr_0070_guest";
const DEFAULT = "spc_0070_default";
const TEAM = "spc_0070_team";
const TEAM_BARE = "spc_0070_team_bare";
const MINE = "spc_0070_mine";
const THEIRS = "spc_0070_theirs";
const NONE = "spc_0070_none"; // a personal space holding no row
// Never offered, switched on in MINE with settings, off in THEIRS, placed in TEAM by a share.
const KEPT = "@mig0070/kept";
const OFFERED = "@mig0070/offered"; // already offered (as `0128` maps every offer)
const OFF_ONLY = "@mig0070/off-only"; // never offered, only switched off in a personal space
const RUNTIME = "@mig0070/runtime"; // bound to the runtime: active by default, not an offer row

const lines: string[] = [];
const run = (apply: boolean) => runOfferPersonalSystemRows({ apply, out: (l) => lines.push(l) });
const pending = async () => {
  const err = await assertNoPendingDataScripts(null, [ENTRY]).then(
    () => null,
    (e: Error) => e,
  );
  return err === null ? 0 : Number(/: (\d+) pending/.exec(err.message)![1]);
};
const query = async <T>(text: string) => toRows<T>(await db.execute(sql.raw(text)));
const SPACE_PACKAGES =
  "SELECT package_id, space_id, enabled, placed_by_offer FROM space_packages ORDER BY 1, 2";
const sp = (p: string, s: string, enabled: boolean, placed: boolean) => ({
  package_id: p,
  space_id: s,
  enabled,
  placed_by_offer: placed,
});

describe("0070 — personal-space rows of system integrations stand on an offer", () => {
  beforeEach(async () => {
    await truncateAll();
    lines.length = 0;
    const fixture = `
      INSERT INTO "user" (id, name, email) VALUES ('${OWNER}', 'O', 'o-0070@test.com'),
        ('${MEMBER}', 'M', 'm-0070@test.com'), ('${GUEST}', 'G', 'g-0070@test.com');
      INSERT INTO organizations (id, name, slug) VALUES ('${ORG}', 'Mig 0070', 'mig0070');
      INSERT INTO spaces (id, org_id, name, is_default) VALUES ('${DEFAULT}', '${ORG}', 'Default', true),
        ('${TEAM}', '${ORG}', 'Team', false), ('${TEAM_BARE}', '${ORG}', 'Bare', false);
      INSERT INTO spaces (id, org_id, name, owner_user_id, visibility) VALUES
        ('${MINE}', '${ORG}', 'Mine', '${OWNER}', 'private'),
        ('${THEIRS}', '${ORG}', 'Theirs', '${MEMBER}', 'private'),
        ('${NONE}', '${ORG}', 'None', '${GUEST}', 'private');
      INSERT INTO packages (id, type, source, draft_manifest) VALUES
        ('${KEPT}', 'integration', 'system', '{"name": "${KEPT}", "_meta": {}}'),
        ('${OFFERED}', 'integration', 'system', '{"name": "${OFFERED}", "_meta": {}}'),
        ('${OFF_ONLY}', 'integration', 'system', '{"name": "${OFF_ONLY}", "_meta": {}}'),
        ('${RUNTIME}', 'integration', 'system', '{"name": "${RUNTIME}", "_meta": {"dev.appstrate/platform": {}}}');
      INSERT INTO space_packages (space_id, package_id, enabled, placed_by_offer, oauth_client_defaults) VALUES
        ('${MINE}', '${KEPT}', true, false, '{"primary": "e0000000-0000-4000-8000-0000000000a1"}');
      INSERT INTO space_packages (space_id, package_id, enabled, placed_by_offer) VALUES
        ('${THEIRS}', '${KEPT}', false, false), ('${TEAM}', '${KEPT}', true, false),
        ('${MINE}', '${OFFERED}', true, false), ('${THEIRS}', '${OFF_ONLY}', false, false),
        ('${MINE}', '${RUNTIME}', true, false);
      INSERT INTO org_package_offers (org_id, package_id, all_personal_spaces, all_team_spaces)
        VALUES ('${ORG}', '${OFFERED}', true, true)`;
    for (const statement of fixture.split(";")) await db.execute(sql.raw(statement));
  });

  it("a dry run writes nothing", async () => {
    const before = await query(SPACE_PACKAGES);
    expect(await pending()).toBe(4);
    const dry = await run(false);
    expect(lines.at(-1)).toContain("DRY RUN");
    expect(dry.offered).toEqual([{ orgId: ORG, packageId: KEPT }]);
    expect(await query(SPACE_PACKAGES)).toEqual(before);
    expect(await query("SELECT 1 FROM org_package_offers")).toHaveLength(1);
    expect(await pending()).toBe(4);
  });

  it("--apply keeps and serves the never-offered row, deletes the switched-off one nothing reaches, flags the rest", async () => {
    await run(true);
    expect(lines).toContain("offers written: 1, rows deleted: 1, rows flagged: 3");
    expect(lines.at(-1)).toBe("0070: APPLIED — committed.");
    expect(await query(SPACE_PACKAGES)).toEqual([
      sp(KEPT, MINE, true, true),
      sp(KEPT, TEAM, true, false),
      sp(KEPT, THEIRS, false, true),
      sp(OFFERED, MINE, true, true),
      sp(RUNTIME, MINE, true, false),
    ]);
    expect(
      await query(
        `SELECT oauth_client_defaults FROM space_packages WHERE space_id = '${MINE}' AND package_id = '${KEPT}'`,
      ),
    ).toEqual([{ oauth_client_defaults: { primary: "e0000000-0000-4000-8000-0000000000a1" } }]);
    expect(
      await query(
        "SELECT package_id, all_personal_spaces, all_team_spaces, offered_by FROM org_package_offers ORDER BY 1",
      ),
    ).toEqual([
      { package_id: KEPT, all_personal_spaces: true, all_team_spaces: false, offered_by: null },
      { package_id: OFFERED, all_personal_spaces: true, all_team_spaces: true, offered_by: null },
    ]);
    // Served where its row is, in every personal space, in no team space the offer does not place it.
    const active = (spaceId: string) => isPackageActiveHere({ orgId: ORG, spaceId }, KEPT);
    expect(await active(MINE)).toBe(true);
    expect(await active(NONE)).toBe(true);
    expect(await active(THEIRS)).toBe(false);
    expect(await active(TEAM)).toBe(true);
    expect(await active(TEAM_BARE)).toBe(false);
    expect(
      await query(
        "SELECT org_id, space_id, actor_type, action, resource_id, before, after FROM audit_events",
      ),
    ).toEqual([
      {
        org_id: ORG,
        space_id: null,
        actor_type: "system",
        action: "package.access_changed",
        resource_id: KEPT,
        before: { allPersonalSpaces: false, allTeamSpaces: false, spaceIds: [TEAM] },
        after: {
          allPersonalSpaces: true,
          allTeamSpaces: false,
          spaceIds: [TEAM],
          reason: "upgrade_kept_personal_rows",
        },
      },
    ]);
    expect(await pending()).toBe(0);
  });

  it("a second --apply writes nothing", async () => {
    await run(true);
    const again = await run(true);
    expect(again).toEqual({ offered: [], deleted: [], flagged: [] });
    expect(await pending()).toBe(0);
  });
});
