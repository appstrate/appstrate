// SPDX-License-Identifier: Apache-2.0

/**
 * Script `0069` on the schema it runs against, the journal through `0126`: a row beta.74 wrote
 * unflagged that the release counts as placed by an offer (a system package not active by default,
 * in a personal space) is flagged `placed_by_offer`; every space where beta.74 ran an `available`
 * offer's package off without a row gets a switched-off row, and the offer becomes `on_by_default`,
 * so drizzle `0127` (which maps that mode to every space, active) changes no space's answer.
 */

import { describe, expect, it } from "bun:test";
import {
  floorDataDir,
  inspectDataDir as inspect,
  rows,
  runMigrationScript,
  useTempDirs,
} from "./helpers/floor-database.ts";

const SCRIPT = new URL("../migration/0069-prepare-offer-reach.ts", import.meta.url).pathname;
/** The last migration of the floor release: the script runs before upgrading past it. */
const FLOOR = "0126_integration_clients_and_model_connections";

const ORG = "e0000000-0000-4000-8000-000000000069";
const OTHER_ORG = "e0000000-0000-4000-8000-000000000169";
const USER = "usr_0069_owner";
const MEMBER = "usr_0069_member";
const HOME = "spc_0069_home";
const TEAM = "spc_0069_team";
const TEAM_ON = "spc_0069_team_on";
const MINE = "spc_0069_mine";
const MINE_OFF = "spc_0069_mine_off";
const ELSEWHERE = "spc_0069_elsewhere";
/** `available`, homed in HOME with a row there; switched on in TEAM_ON, off in MINE_OFF. */
const SKILL = "@mig0069/skill";
/** `available`, homed in HOME with no row anywhere: beta.74 ran it nowhere. */
const BARE = "@mig0069/bare";
/** `available`, a system integration not bound to the runtime: off by default. */
const SYS_INT = "@mig0069/sys-int";
/** `available`, a system integration bound to the runtime: active by default everywhere. */
const RUNTIME_INT = "@mig0069/runtime-int";
/** `available`, a system skill: active by default everywhere. */
const SYS_SKILL = "@mig0069/sys-skill";
/** No offer, a system integration not bound to the runtime, with beta.74's unflagged rows. */
const SYS_PLACED = "@mig0069/sys-placed";
/** `on_by_default`: left as it is. */
const ON = "@mig0069/on";

const FIXTURE = `
  INSERT INTO "user" (id, name, email) VALUES
    ('${USER}', 'Owner', 'owner-0069@test.com'), ('${MEMBER}', 'Member', 'member-0069@test.com');
  INSERT INTO organizations (id, name, slug) VALUES
    ('${ORG}', 'Mig 0069', 'mig0069'), ('${OTHER_ORG}', 'Other 0069', 'other0069');
  INSERT INTO org_members (org_id, user_id, role) VALUES
    ('${ORG}', '${USER}', 'owner'), ('${ORG}', '${MEMBER}', 'member');
  INSERT INTO spaces (id, org_id, name, is_default) VALUES
    ('${HOME}', '${ORG}', 'Home', true), ('${TEAM}', '${ORG}', 'Team', false),
    ('${TEAM_ON}', '${ORG}', 'Team on', false), ('${ELSEWHERE}', '${OTHER_ORG}', 'Elsewhere', true);
  INSERT INTO spaces (id, org_id, name, owner_user_id, visibility) VALUES
    ('${MINE}', '${ORG}', 'Mine', '${USER}', 'private'),
    ('${MINE_OFF}', '${ORG}', 'Member', '${MEMBER}', 'private');
  INSERT INTO packages (id, org_id, type, home_space_id) VALUES
    ('${SKILL}', '${ORG}', 'skill', '${HOME}'),
    ('${BARE}', '${ORG}', 'agent', '${HOME}'),
    ('${ON}', '${ORG}', 'skill', '${HOME}');
  INSERT INTO packages (id, type, source, draft_manifest) VALUES
    ('${SYS_INT}', 'integration', 'system', '{"name": "${SYS_INT}", "_meta": {}}'),
    ('${RUNTIME_INT}', 'integration', 'system',
      '{"name": "${RUNTIME_INT}", "_meta": {"dev.appstrate/platform": {}}}'),
    ('${SYS_SKILL}', 'skill', 'system', NULL),
    ('${SYS_PLACED}', 'integration', 'system', '{"name": "${SYS_PLACED}", "_meta": {}}');
  INSERT INTO space_packages (space_id, package_id, enabled, placed_by_offer) VALUES
    ('${HOME}', '${SKILL}', true, false),
    ('${TEAM_ON}', '${SKILL}', true, true),
    ('${MINE_OFF}', '${SKILL}', false, true),
    ('${MINE}', '${SYS_PLACED}', true, false),
    ('${TEAM}', '${SYS_PLACED}', true, false),
    ('${MINE}', '${RUNTIME_INT}', true, false);
  INSERT INTO org_package_offers (org_id, package_id, mode) VALUES
    ('${ORG}', '${SKILL}', 'available'), ('${ORG}', '${BARE}', 'available'),
    ('${ORG}', '${SYS_INT}', 'available'), ('${ORG}', '${RUNTIME_INT}', 'available'),
    ('${ORG}', '${SYS_SKILL}', 'available'), ('${ORG}', '${ON}', 'on_by_default');
`;

const tempDir = useTempDirs();
const floorDatabase = () =>
  floorDataDir({ through: FLOOR, fixture: FIXTURE, dir: tempDir("pglite-0069-") });
const runScript = (dataDir: string, apply: boolean) =>
  runMigrationScript(SCRIPT, dataDir, { apply, cwd: tempDir("cwd-0069-") });

const SPACE_PACKAGES = `SELECT package_id, space_id, enabled, placed_by_offer FROM space_packages
  ORDER BY package_id, space_id`;
const BEFORE = [
  { package_id: RUNTIME_INT, space_id: MINE, enabled: true, placed_by_offer: false },
  { package_id: SKILL, space_id: HOME, enabled: true, placed_by_offer: false },
  { package_id: SKILL, space_id: MINE_OFF, enabled: false, placed_by_offer: true },
  { package_id: SKILL, space_id: TEAM_ON, enabled: true, placed_by_offer: true },
  { package_id: SYS_PLACED, space_id: MINE, enabled: true, placed_by_offer: false },
  { package_id: SYS_PLACED, space_id: TEAM, enabled: true, placed_by_offer: false },
];
const SUMMARY =
  "rows flagged placed_by_offer: 1, offers turned on_by_default: 5, switched-off rows written: 12";

describe("0069 — prepare the offer reach", () => {
  it("a dry run writes nothing", async () => {
    const dataDir = await floorDatabase();
    const lines = runScript(dataDir, false);
    expect(lines[0]).toBe("0069 — DRY RUN");
    expect(lines[1]).toBe(`database: PGlite at ${dataDir}`);
    expect(lines).toContain(SUMMARY);
    expect(lines.at(-1)).toContain("DRY RUN — rolled back");
    await inspect(dataDir, async (pg) => {
      expect(await rows(pg, SPACE_PACKAGES)).toEqual(BEFORE);
      expect(
        await rows(pg, "SELECT 1 FROM org_package_offers WHERE mode = 'available'"),
      ).toHaveLength(5);
      expect(await rows(pg, "SELECT 1 FROM audit_events")).toHaveLength(0);
    });
  }, 60_000);

  it("--apply flags beta.74's unflagged offer rows, switches each space beta.74 ran it off in off, and a second --apply writes nothing", async () => {
    const dataDir = await floorDatabase();
    const lines = runScript(dataDir, true);
    expect(lines).toContain(SUMMARY);
    expect(lines).toContain(`  ${SYS_PLACED} in ${MINE}: placed_by_offer false → true`);
    expect(lines).toContain(
      `  ${SKILL} in ${ORG}: available → on_by_default, switched off in 2 space(s): ${MINE}, ${TEAM}`,
    );
    expect(lines).toContain(
      `  ${RUNTIME_INT} in ${ORG}: available → on_by_default, switched off in 0 space(s)`,
    );
    expect(lines.at(-1)).toBe("0069: APPLIED — committed.");

    await inspect(dataDir, async (pg) => {
      const off = (packageId: string, spaceId: string, placedByOffer: boolean) => ({
        package_id: packageId,
        space_id: spaceId,
        enabled: false,
        placed_by_offer: placedByOffer,
      });
      const allSpaces = [HOME, MINE, MINE_OFF, TEAM, TEAM_ON];
      expect(await rows(pg, SPACE_PACKAGES)).toEqual([
        // The home ran it off with no row, as every other space did: it keeps that answer, as
        // the home's own row (`deactivatePackage` never marks a home row `placed_by_offer`).
        ...allSpaces.map((space) => off(BARE, space, space !== HOME)),
        // Active by default: an offer never placed it, wherever its row sits.
        BEFORE[0],
        // The spaces with a row keep it; the two without one get the switched-off row.
        BEFORE[1],
        off(SKILL, MINE, true),
        BEFORE[2],
        off(SKILL, TEAM, true),
        BEFORE[3],
        // A system package not active by default reaches a personal space only through an offer:
        // its row there is an offer row, in a team space it is not.
        ...allSpaces.map((space) => off(SYS_INT, space, space === MINE || space === MINE_OFF)),
        // Beta.74 wrote it unflagged in the personal space: flagged, so the release's retraction
        // reaches it; the team space's row is left as it is.
        { ...BEFORE[4], placed_by_offer: true },
        BEFORE[5],
      ]);
      // Every offer is now `on_by_default`, so drizzle 0127 applies; the other org is untouched.
      expect(
        await rows(pg, "SELECT package_id, mode FROM org_package_offers ORDER BY package_id"),
      ).toEqual([
        { package_id: BARE, mode: "on_by_default" },
        { package_id: ON, mode: "on_by_default" },
        { package_id: RUNTIME_INT, mode: "on_by_default" },
        { package_id: SKILL, mode: "on_by_default" },
        { package_id: SYS_INT, mode: "on_by_default" },
        { package_id: SYS_SKILL, mode: "on_by_default" },
      ]);
      expect(
        await rows(
          pg,
          `SELECT org_id, actor_type, resource_id, before, after FROM audit_events
           WHERE action = 'package.offer_mode_changed' AND resource_id = '${SKILL}'`,
        ),
      ).toEqual([
        {
          org_id: ORG,
          actor_type: "system",
          resource_id: SKILL,
          before: { mode: "available" },
          after: {
            orgId: ORG,
            mode: "on_by_default",
            reason: "offer_reach",
            switchedOffSpaceIds: [MINE, TEAM],
          },
        },
      ]);
      expect(await rows(pg, "SELECT resource_id FROM audit_events ORDER BY resource_id")).toEqual(
        [BARE, RUNTIME_INT, SKILL, SYS_INT, SYS_SKILL].map((id) => ({ resource_id: id })),
      );
    });

    const again = runScript(dataDir, true);
    expect(again).toContain(
      "rows flagged placed_by_offer: 0, offers turned on_by_default: 0, switched-off rows written: 0",
    );
    await inspect(dataDir, async (pg) => {
      expect(await rows(pg, "SELECT 1 FROM space_packages")).toHaveLength(18);
      expect(await rows(pg, "SELECT 1 FROM space_packages WHERE placed_by_offer")).toHaveLength(11);
      expect(await rows(pg, "SELECT 1 FROM audit_events")).toHaveLength(5);
    });
  }, 60_000);
  it("on a database past drizzle 0127 says so and writes nothing", async () => {
    const dataDir = await floorDataDir({
      through: "0127_offer_reach",
      fixture: "",
      dir: tempDir("pglite-0069-past-"),
    });
    const lines = runScript(dataDir, true);
    expect(lines).toContain(
      "drizzle 0127 is applied (`org_package_offers.mode` is gone): nothing left to do.",
    );
    expect(lines.at(-1)).toBe("0069: APPLIED — committed.");
  }, 60_000);
});
