// SPDX-License-Identifier: Apache-2.0

/**
 * Script `0069` on a database at drizzle `0125` (beta.74's last entry, where it runs in production):
 * deletes the system rows no offer reaches in a personal space, flags beta.74's unflagged offer
 * rows, writes the switched-off rows and turns every offer `on_by_default`, so drizzle `0126` and
 * `0127` then apply and change no answer.
 */

import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { journalPGlite } from "../../apps/api/test/helpers/journal.ts";

const SCRIPT = new URL("../migration/0069-prepare-offer-reach.ts", import.meta.url).pathname;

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
// Offers, all `available` except ON (`on_by_default`, left as it is):
const SKILL = "@mig0069/skill"; // homed in HOME with a row there; on in TEAM_ON, off in MINE_OFF
const BARE = "@mig0069/bare"; // homed in HOME, no row anywhere: beta.74 ran it nowhere
const SYS_INT = "@mig0069/sys-int"; // system integration, not bound to the runtime: off by default
const RUNTIME_INT = "@mig0069/runtime-int"; // system integration bound to the runtime: active by default
const SYS_SKILL = "@mig0069/sys-skill"; // system skill: active by default everywhere
const ON = "@mig0069/on";
const SYS_PLACED = "@mig0069/sys-placed"; // no offer: system integration with beta.74 unflagged rows

const FIXTURE = `
  INSERT INTO "user" (id, name, email) VALUES ('${USER}', 'Owner', 'o-0069@test.com'), ('${MEMBER}', 'Member', 'm-0069@test.com');
  INSERT INTO organizations (id, name, slug) VALUES ('${ORG}', 'Mig 0069', 'mig0069'), ('${OTHER_ORG}', 'Other 0069', 'other0069');
  INSERT INTO org_members (org_id, user_id, role) VALUES ('${ORG}', '${USER}', 'owner'), ('${ORG}', '${MEMBER}', 'member');
  INSERT INTO spaces (id, org_id, name, is_default) VALUES ('${HOME}', '${ORG}', 'Home', true), ('${TEAM}', '${ORG}', 'Team', false),
    ('${TEAM_ON}', '${ORG}', 'Team on', false), ('${ELSEWHERE}', '${OTHER_ORG}', 'Elsewhere', true);
  INSERT INTO spaces (id, org_id, name, owner_user_id, visibility) VALUES
    ('${MINE}', '${ORG}', 'Mine', '${USER}', 'private'), ('${MINE_OFF}', '${ORG}', 'Member', '${MEMBER}', 'private');
  INSERT INTO packages (id, org_id, type, home_space_id) VALUES
    ('${SKILL}', '${ORG}', 'skill', '${HOME}'), ('${BARE}', '${ORG}', 'agent', '${HOME}'), ('${ON}', '${ORG}', 'skill', '${HOME}');
  INSERT INTO packages (id, type, source, draft_manifest) VALUES
    ('${SYS_INT}', 'integration', 'system', '{"name": "${SYS_INT}", "_meta": {}}'),
    ('${RUNTIME_INT}', 'integration', 'system', '{"name": "${RUNTIME_INT}", "_meta": {"dev.appstrate/platform": {}}}'),
    ('${SYS_SKILL}', 'skill', 'system', NULL),
    ('${SYS_PLACED}', 'integration', 'system', '{"name": "${SYS_PLACED}", "_meta": {}}');
  INSERT INTO space_packages (space_id, package_id, enabled, placed_by_offer) VALUES
    ('${HOME}', '${SKILL}', true, false), ('${TEAM_ON}', '${SKILL}', true, true), ('${MINE_OFF}', '${SKILL}', false, true),
    ('${MINE}', '${SYS_PLACED}', true, false), ('${TEAM}', '${SYS_PLACED}', true, false), ('${MINE}', '${RUNTIME_INT}', true, false),
    ('${MINE_OFF}', '${SYS_INT}', true, false);
  INSERT INTO package_schedules (id, package_id, user_id, org_id, space_id, cron_expression, enabled, next_run_at) VALUES
    ('sch_0069_mine', '${SYS_PLACED}', '${USER}', '${ORG}', '${MINE}', '0 * * * *', true, now()),
    ('sch_0069_mine_off', '${SYS_PLACED}', '${USER}', '${ORG}', '${MINE}', '0 * * * *', false, NULL),
    ('sch_0069_team', '${SYS_PLACED}', '${USER}', '${ORG}', '${TEAM}', '0 * * * *', true, now());
  INSERT INTO org_package_offers (org_id, package_id, mode) VALUES
    ('${ORG}', '${SKILL}', 'available'), ('${ORG}', '${BARE}', 'available'), ('${ORG}', '${SYS_INT}', 'available'),
    ('${ORG}', '${RUNTIME_INT}', 'available'), ('${ORG}', '${SYS_SKILL}', 'available'), ('${ORG}', '${ON}', 'on_by_default');
`;

const root = mkdtempSync(join(tmpdir(), "mig-0069-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

async function floorDataDir(through: string, fixture: string): Promise<string> {
  const dir = mkdtempSync(join(root, "pglite-"));
  const pg = await journalPGlite({ through });
  try {
    await pg.exec(fixture);
    await new PGlite(dir, { loadDataDir: await pg.dumpDataDir() }).close();
    return dir;
  } finally {
    await pg.close();
  }
}

/** The script's stdout lines on `dataDir` (cwd `root` holds no `.env`); asserts exit code 0. */
function run(dataDir: string, apply: boolean): string[] {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => k !== "DATABASE_URL" && k !== "PGLITE_DATA_DIR"),
  );
  const proc = Bun.spawnSync(["bun", SCRIPT, ...(apply ? ["--apply"] : [])], {
    cwd: root,
    env: { ...env, PGLITE_DATA_DIR: dataDir },
  });
  const lines = proc.stdout.toString().trimEnd().split("\n");
  expect({ exitCode: proc.exitCode, lines }).toMatchObject({ exitCode: 0 });
  return lines;
}

async function query(dataDir: string, sql: string) {
  const pg = new PGlite(dataDir);
  const { rows } = await pg.query(sql).finally(() => pg.close());
  return rows;
}

const sp = (p: string, s: string, enabled: boolean, placed: boolean) => ({
  package_id: p,
  space_id: s,
  enabled,
  placed_by_offer: placed,
});
const off = (pkg: string, space: string, placed: boolean) => sp(pkg, space, false, placed);
const SPACE_PACKAGES =
  "SELECT package_id, space_id, enabled, placed_by_offer FROM space_packages ORDER BY 1, 2";
const OFFERS = "SELECT package_id, mode FROM org_package_offers ORDER BY package_id";
const OFFER_IDS = [BARE, ON, RUNTIME_INT, SKILL, SYS_INT, SYS_SKILL];
const offers = (mode: (id: string) => string) =>
  OFFER_IDS.map((id) => ({ package_id: id, mode: mode(id) }));
const SUMMARY =
  "rows deleted (no offer): 1, schedules disabled: 1, rows flagged placed_by_offer: 1, offers turned on_by_default: 5, switched-off rows written: 11";
const SCHEDULES =
  "SELECT id, enabled, disabled_reason, next_run_at FROM package_schedules ORDER BY id";

describe("0069 — prepare the offer reach", () => {
  it("a dry run writes nothing; --apply writes the expected rows, flags, offers and audit; a second --apply writes nothing", async () => {
    const dataDir = await floorDataDir("0125_space_package_oauth_client_defaults", FIXTURE);
    const before = await query(dataDir, SPACE_PACKAGES);

    const dry = run(dataDir, false);
    expect(dry.slice(0, 2)).toEqual(["0069 — DRY RUN", `database: PGlite at ${dataDir}`]);
    expect(dry).toContain(SUMMARY);
    expect(dry.at(-1)).toContain("DRY RUN — rolled back");
    expect(await query(dataDir, SPACE_PACKAGES)).toEqual(before);
    expect(await query(dataDir, OFFERS)).toEqual(
      offers((id) => (id === ON ? "on_by_default" : "available")),
    );
    expect(await query(dataDir, "SELECT 1 FROM audit_events")).toHaveLength(0);

    const lines = run(dataDir, true);
    expect(lines).toContain(SUMMARY);
    expect(lines).toContain(
      `  ${SYS_PLACED} in ${MINE}: no offer reaches it, row deleted, schedule(s) disabled: sch_0069_mine`,
    );
    expect(lines).toContain(`  ${SYS_INT} in ${MINE_OFF}: placed_by_offer false → true`);
    expect(lines).toContain(
      `  ${SKILL} in ${ORG}: available → on_by_default, switched off in 2 space(s): ${MINE}, ${TEAM}`,
    );
    expect(lines).toContain(
      `  ${RUNTIME_INT} in ${ORG}: available → on_by_default, switched off in 0 space(s)`,
    );
    expect(lines.at(-1)).toBe("0069: APPLIED — committed.");

    const all = [HOME, MINE, MINE_OFF, TEAM, TEAM_ON];
    expect(await query(dataDir, SPACE_PACKAGES)).toEqual([
      // The home keeps its answer as its own row, never `placed_by_offer`.
      ...all.map((s) => off(BARE, s, s !== HOME)),
      // Active by default: an offer never placed it.
      sp(RUNTIME_INT, MINE, true, false),
      // Spaces with a row keep it; the two without get a switched-off row.
      sp(SKILL, HOME, true, false),
      off(SKILL, MINE, true),
      off(SKILL, MINE_OFF, true),
      off(SKILL, TEAM, true),
      sp(SKILL, TEAM_ON, true, true),
      // Not active by default: an offer row in a personal space, not in a team space. The
      // unflagged row of MINE_OFF is flagged and stays on.
      ...all.map((s) =>
        s === MINE_OFF ? sp(SYS_INT, s, true, true) : off(SYS_INT, s, s === MINE),
      ),
      // No offer reaches the personal space's row: deleted. The team space's row is left as it is.
      sp(SYS_PLACED, TEAM, true, false),
    ]);
    expect(await query(dataDir, SCHEDULES)).toEqual([
      {
        id: "sch_0069_mine",
        enabled: false,
        disabled_reason: "package_removed",
        next_run_at: null,
      },
      { id: "sch_0069_mine_off", enabled: false, disabled_reason: null, next_run_at: null },
      { id: "sch_0069_team", enabled: true, disabled_reason: null, next_run_at: expect.any(Date) },
    ]);
    // Every offer is now `on_by_default`, so drizzle 0127 applies; the other org is untouched.
    expect(await query(dataDir, OFFERS)).toEqual(offers(() => "on_by_default"));
    expect(
      await query(
        dataDir,
        `SELECT before, after FROM audit_events
         WHERE action = 'package.offer_mode_changed' AND resource_id = '${SKILL}'`,
      ),
    ).toEqual([
      {
        before: { mode: "available" },
        after: {
          orgId: ORG,
          mode: "on_by_default",
          reason: "offer_reach",
          switchedOffSpaceIds: [MINE, TEAM],
        },
      },
    ]);
    expect(
      await query(
        dataDir,
        "SELECT org_id, resource_id FROM audit_events WHERE actor_type = 'system' ORDER BY resource_id",
      ),
    ).toEqual(
      [BARE, RUNTIME_INT, SKILL, SYS_INT, SYS_SKILL].map((id) => ({
        org_id: ORG,
        resource_id: id,
      })),
    );

    expect(run(dataDir, true)).toContain(
      "rows deleted (no offer): 0, schedules disabled: 0, rows flagged placed_by_offer: 0, offers turned on_by_default: 0, switched-off rows written: 0",
    );

    // The release's migrations then apply from `0125`: `0127`'s guard no longer refuses.
    const pg = new PGlite(dataDir);
    try {
      for (const file of [
        "0126_integration_clients_and_model_connections",
        "0127_offer_reach",
      ] as const) {
        const migration = await Bun.file(
          new URL(`../../packages/db/drizzle/${file}.sql`, import.meta.url),
        ).text();
        await pg.transaction((tx) => tx.exec(migration.replaceAll("--> statement-breakpoint", "")));
      }
      expect((await pg.query("SELECT count(*)::int AS n FROM org_package_offers")).rows).toEqual([
        { n: 6 },
      ]);
    } finally {
      await pg.close();
    }
  }, 60_000);

  it("on a database past drizzle 0127 says so and writes nothing", async () => {
    const lines = run(await floorDataDir("0127_offer_reach", ""), true);
    expect(lines.at(-1)).toBe(
      "0069: nothing to do — drizzle 0127 is applied (`org_package_offers.mode` is gone).",
    );
    expect(lines.join("\n")).not.toContain("APPLIED");
  }, 60_000);
});
