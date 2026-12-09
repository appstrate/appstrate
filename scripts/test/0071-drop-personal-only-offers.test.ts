// SPDX-License-Identifier: Apache-2.0

/**
 * Script `0071` on a database at drizzle `0129` (main before the personal axis was retired): it
 * deletes the offers reaching no team space, audited as a withdrawal, and leaves the others; until
 * it has run, drizzle `0131` refuses and applies nothing, then applies. A dry run and a second
 * `--apply` write nothing.
 */

import { describe, expect, it } from "bun:test";
import {
  floorDataDir,
  inspectDataDir,
  migrateEmbedded,
  migrateEmbeddedToHead,
  rows,
  runMigrationScript,
  useTempDirs,
} from "./helpers/floor-database.ts";

const SCRIPT = new URL("../migration/0071-drop-personal-only-offers.ts", import.meta.url).pathname;
const FLOOR = "0129_org_package_settings";
const RELEASE = "0131_personal_reach_derived";

const ORG = "e0000000-0000-4000-8000-000000000071";
const OWNER = "usr_0071_owner";
const HOME = "spc_0071_home";
const MINE = "spc_0071_mine";
const PERSONAL_ONLY = "@mig0071/personal-only"; // org package, offered to every personal space
const TEAMS = "@mig0071/teams"; // offered to every team space
const BOTH = "@mig0071/both"; // offered to both axes
const SYSTEM = "@mig0071/system"; // system package, personal axis only

const FIXTURE = `
  INSERT INTO "user" (id, name, email) VALUES ('${OWNER}', 'O', 'o-0071@test.com');
  INSERT INTO organizations (id, name, slug) VALUES ('${ORG}', 'Mig 0071', 'mig0071');
  INSERT INTO spaces (id, org_id, name, is_default) VALUES ('${HOME}', '${ORG}', 'Home', true);
  INSERT INTO spaces (id, org_id, name, owner_user_id, visibility)
    VALUES ('${MINE}', '${ORG}', 'Mine', '${OWNER}', 'private');
  INSERT INTO packages (id, org_id, type, home_space_id) VALUES
    ('${PERSONAL_ONLY}', '${ORG}', 'skill', '${HOME}'), ('${TEAMS}', '${ORG}', 'skill', '${HOME}'),
    ('${BOTH}', '${ORG}', 'skill', '${HOME}');
  INSERT INTO packages (id, type, source, draft_manifest)
    VALUES ('${SYSTEM}', 'integration', 'system', '{"name": "${SYSTEM}", "_meta": {}}');
  INSERT INTO org_package_offers (org_id, package_id, all_personal_spaces, all_team_spaces) VALUES
    ('${ORG}', '${PERSONAL_ONLY}', true, false), ('${ORG}', '${TEAMS}', false, true),
    ('${ORG}', '${BOTH}', true, true), ('${ORG}', '${SYSTEM}', true, false);`;

const tempDir = useTempDirs();
const prepared = () =>
  floorDataDir({ through: FLOOR, fixture: FIXTURE, dir: tempDir("pglite-0071-") });
const run = (dataDir: string, apply: boolean) =>
  runMigrationScript(SCRIPT, { PGLITE_DATA_DIR: dataDir }, { apply, cwd: tempDir("cwd-0071-") });
const query = (dataDir: string, sql: string) =>
  inspectDataDir(dataDir, (pg) => rows<Record<string, unknown>>(pg, sql));
const OFFERS = "SELECT package_id FROM org_package_offers ORDER BY 1";
const refusal = (error: unknown) => {
  const { message, cause } = error as Error & { cause?: Error };
  return `${message}\n${cause?.message ?? ""}`;
};

describe("0071 — drop the offers reaching no team space", () => {
  it("a dry run writes nothing", async () => {
    const dataDir = await prepared();
    const lines = run(dataDir, false);
    expect(lines.at(-1)).toContain("DRY RUN");
    expect(lines).toContain("offers deleted: 2");
    expect(await query(dataDir, OFFERS)).toHaveLength(4);
    expect(await query(dataDir, "SELECT 1 FROM audit_events")).toHaveLength(0);
  });

  it("drizzle 0131 refuses until --apply has deleted them, audited; a second --apply writes nothing", async () => {
    const dataDir = await prepared();
    const refused = await migrateEmbedded(dataDir, RELEASE).catch((e: unknown) => e);
    expect(refusal(refused)).toContain(
      "2 offer(s) reach no team space: run scripts/migration/0071-drop-personal-only-offers.ts",
    );
    expect(await query(dataDir, OFFERS)).toHaveLength(4);

    const lines = run(dataDir, true);
    expect(lines.at(-1)).toBe("0071: APPLIED — committed.");
    expect(await query(dataDir, OFFERS)).toEqual([{ package_id: BOTH }, { package_id: TEAMS }]);
    expect(
      await query(
        dataDir,
        "SELECT org_id, space_id, actor_type, action, resource_id, before, after FROM audit_events ORDER BY resource_id, action",
      ),
    ).toEqual([
      {
        org_id: ORG,
        space_id: HOME,
        actor_type: "system",
        action: "package.access_changed",
        resource_id: PERSONAL_ONLY,
        before: { allPersonalSpaces: true, allTeamSpaces: false, spaceIds: [] },
        after: {
          allPersonalSpaces: false,
          allTeamSpaces: false,
          spaceIds: [],
          leftSpaceIds: [],
          enteredSpaceIds: [],
          reason: "personal_axis_retired",
        },
      },
      {
        org_id: ORG,
        space_id: MINE,
        actor_type: "system",
        action: "package.space_left",
        resource_id: PERSONAL_ONLY,
        before: null,
        after: { spaceId: MINE },
      },
      {
        org_id: ORG,
        space_id: null,
        actor_type: "system",
        action: "package.access_changed",
        resource_id: SYSTEM,
        before: { allPersonalSpaces: true, allTeamSpaces: false, spaceIds: [] },
        after: {
          allPersonalSpaces: false,
          allTeamSpaces: false,
          spaceIds: [],
          leftSpaceIds: [],
          enteredSpaceIds: [],
          reason: "personal_axis_retired",
        },
      },
      {
        org_id: ORG,
        space_id: MINE,
        actor_type: "system",
        action: "package.space_left",
        resource_id: SYSTEM,
        before: null,
        after: { spaceId: MINE },
      },
    ]);

    const again = run(dataDir, true);
    expect(again).toContain("offers deleted: 0");
    expect(await query(dataDir, "SELECT 1 FROM audit_events")).toHaveLength(4);

    // `0131` now applies: the axis columns are gone, presence of the row is the offer.
    await migrateEmbeddedToHead(dataDir);
    expect(
      await query(
        dataDir,
        "SELECT column_name FROM information_schema.columns WHERE table_name = 'org_package_offers' ORDER BY 1",
      ),
    ).toEqual([
      { column_name: "created_at" },
      { column_name: "offered_by" },
      { column_name: "org_id" },
      { column_name: "package_id" },
    ]);
    expect(await query(dataDir, OFFERS)).toEqual([{ package_id: BOTH }, { package_id: TEAMS }]);
  });

  it("on a database past drizzle 0131 says so and writes nothing", async () => {
    const dataDir = await prepared();
    await migrateEmbedded(dataDir, FLOOR);
    run(dataDir, true);
    await migrateEmbeddedToHead(dataDir);
    const lines = run(dataDir, true);
    expect(lines.at(-1)).toBe(
      "0071: nothing to do — drizzle 0131 is applied (`org_package_offers.all_personal_spaces` is gone).",
    );
  });
});
