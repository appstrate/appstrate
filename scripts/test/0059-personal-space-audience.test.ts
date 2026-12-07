// SPDX-License-Identifier: Apache-2.0

/**
 * Script `0059` on a database at drizzle `0125` (beta.74's last entry, the schema it ran against):
 * a personal space keeps only what its organization offers.
 */

import { describe, expect, it } from "bun:test";
import {
  floorDataDir,
  inspectDataDir,
  rows,
  runMigrationScript,
  useTempDirs,
} from "./helpers/floor-database.ts";

const SCRIPT = new URL("../migration/0059-personal-space-audience.ts", import.meta.url).pathname;

const ORG = "e0000000-0000-4000-8000-000000000059";
const USER = "usr_0059_owner";
const HOME = "spc_0059_home";
const TEAM = "spc_0059_team";
const PERSONAL = "spc_0059_mine";
const TEAM_AGENT = "@mig0059/team-agent";
const OWN_AGENT = "@mig0059/own-agent";
const OFFERED = "@mig0059/offered";
const INT_ON = "@mig0059/int-on";
const INT_OFF = "@mig0059/int-off";
const SYSTEM = "@mig0059/system";

const BASE = `
  INSERT INTO "user" (id, name, email) VALUES ('${USER}', 'Owner', 'o-0059@test.com');
  INSERT INTO organizations (id, name, slug) VALUES ('${ORG}', 'Mig 0059', 'mig0059');
  INSERT INTO spaces (id, org_id, name, is_default) VALUES
    ('${HOME}', '${ORG}', 'Home', true), ('${TEAM}', '${ORG}', 'Team', false);
  INSERT INTO spaces (id, org_id, name, owner_user_id, visibility) VALUES
    ('${PERSONAL}', '${ORG}', 'Mine', '${USER}', 'private');
  INSERT INTO packages (id, org_id, type, home_space_id) VALUES
    ('${TEAM_AGENT}', '${ORG}', 'agent', '${HOME}'), ('${OWN_AGENT}', '${ORG}', 'agent', '${PERSONAL}'),
    ('${OFFERED}', '${ORG}', 'skill', '${HOME}'), ('${INT_ON}', '${ORG}', 'integration', '${HOME}'),
    ('${INT_OFF}', '${ORG}', 'integration', '${HOME}');
  INSERT INTO packages (id, type, source) VALUES ('${SYSTEM}', 'skill', 'system');
  INSERT INTO org_package_offers (org_id, package_id, mode) VALUES ('${ORG}', '${OFFERED}', 'available');
`;

/** What a database holds before the script: rows in the personal space outside any offer. */
const LEGACY = `
  INSERT INTO space_packages (space_id, package_id, enabled, shared_by) VALUES
    ('${PERSONAL}', '${OWN_AGENT}', true, NULL), ('${PERSONAL}', '${OFFERED}', true, NULL),
    ('${PERSONAL}', '${SYSTEM}', true, NULL), ('${PERSONAL}', '${INT_ON}', true, NULL),
    ('${PERSONAL}', '${INT_OFF}', false, NULL), ('${PERSONAL}', '${TEAM_AGENT}', true, '${USER}'),
    ('${TEAM}', '${TEAM_AGENT}', true, NULL), ('${TEAM}', '${INT_ON}', true, NULL);
  INSERT INTO package_schedules (id, package_id, user_id, org_id, space_id, cron_expression, enabled, next_run_at) VALUES
    ('sch_0059_mine', '${TEAM_AGENT}', '${USER}', '${ORG}', '${PERSONAL}', '0 * * * *', true, now()),
    ('sch_0059_team', '${TEAM_AGENT}', '${USER}', '${ORG}', '${TEAM}', '0 * * * *', true, now());
`;

const tempDir = useTempDirs();
const database = (fixture: string, retiredNotification = false) =>
  floorDataDir({
    through: "0125_space_package_oauth_client_defaults",
    fixture: BASE + fixture,
    dir: tempDir("pglite-0059-"),
    // The kind CHECK is NOT VALID after drizzle 0117 and still refuses the retired kind: drop it to
    // seed one, then state it again as it was.
    prepare: retiredNotification
      ? async (pg) => {
          const [{ def }] = (
            await pg.query<{ def: string }>(
              "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'notifications_type_valid'",
            )
          ).rows as [{ def: string }];
          await pg.exec(`
            ALTER TABLE notifications DROP CONSTRAINT notifications_type_valid;
            INSERT INTO notifications (org_id, space_id, recipient_type, recipient_id, type)
              VALUES ('${ORG}', '${PERSONAL}', 'user', '${USER}', 'package_shared');
            ALTER TABLE notifications ADD CONSTRAINT notifications_type_valid ${def.replace(/ NOT VALID$/, "")} NOT VALID;
          `);
        }
      : undefined,
  });
const run = (dataDir: string, apply: boolean) =>
  runMigrationScript(SCRIPT, dataDir, { apply, cwd: tempDir("cwd-0059-") });
const query = (dataDir: string, sql: string) =>
  inspectDataDir(dataDir, (pg) => rows<Record<string, unknown>>(pg, sql));
const rowsOf = async (dataDir: string, space: string) =>
  (
    await query(
      dataDir,
      `SELECT package_id FROM space_packages WHERE space_id = '${space}' ORDER BY package_id`,
    )
  ).map((r) => r.package_id);
const constraintValidated = async (dataDir: string) =>
  (
    await query(
      dataDir,
      "SELECT convalidated FROM pg_constraint WHERE conname = 'notifications_type_valid'",
    )
  )[0]!.convalidated;
const COUNTS = `SELECT
  (SELECT count(*)::int FROM org_package_offers) AS offers,
  (SELECT count(*)::int FROM space_packages WHERE space_id = '${PERSONAL}') AS personal_rows,
  (SELECT count(*)::int FROM notifications) AS notifications,
  (SELECT count(*)::int FROM audit_events) AS audits`;

describe("0059 — personal spaces take the org offer only", () => {
  it("a dry run writes nothing", async () => {
    const dataDir = await database(LEGACY, true);
    const lines = run(dataDir, false);
    expect(lines.slice(0, 2)).toEqual(["0059 — DRY RUN", `database: PGlite at ${dataDir}`]);
    expect(lines.at(-1)).toContain("DRY RUN");
    expect(await query(dataDir, COUNTS)).toEqual([
      { offers: 1, personal_rows: 6, notifications: 1, audits: 0 },
    ]);
    expect(await constraintValidated(dataDir)).toBe(false);
  }, 60_000);

  it("--apply offers the enabled integration, deletes the rest, and leaves the rest alone; a second --apply writes nothing", async () => {
    const dataDir = await database(LEGACY, true);
    const lines = run(dataDir, true);
    expect(lines).toContain(
      "offers created: 1, rows kept by an offer: 2, rows deleted: 2, schedules disabled: 1, notifications deleted: 1",
    );
    expect(lines.at(-1)).toBe("0059: APPLIED — committed.");

    // (a) the offer, with its audit; the row stays.
    expect(
      await query(
        dataDir,
        `SELECT mode, offered_by FROM org_package_offers WHERE package_id = '${INT_ON}'`,
      ),
    ).toEqual([{ mode: "available", offered_by: null }]);
    expect(
      await query(
        dataDir,
        `SELECT actor_type, resource_id, after FROM audit_events WHERE action = 'package.offered_to_org'`,
      ),
    ).toEqual([
      {
        actor_type: "system",
        resource_id: INT_ON,
        after: { orgId: ORG, mode: "available", reason: "personal_space_audience" },
      },
    ]);
    // Both rows an offer keeps go with it from now on.
    expect(
      (
        await query(
          dataDir,
          `SELECT package_id FROM space_packages
           WHERE space_id = '${PERSONAL}' AND placed_by_offer ORDER BY package_id`,
        )
      ).map((r) => r.package_id),
    ).toEqual([INT_ON, OFFERED].sort());
    // (b) deleted rows, schedule disabled, audits.
    expect(await rowsOf(dataDir, PERSONAL)).toEqual([INT_ON, OFFERED, OWN_AGENT, SYSTEM].sort());
    expect(await rowsOf(dataDir, TEAM)).toEqual([INT_ON, TEAM_AGENT].sort());
    expect(
      await query(
        dataDir,
        "SELECT id, enabled, disabled_reason FROM package_schedules ORDER BY id",
      ),
    ).toEqual([
      { id: "sch_0059_mine", enabled: false, disabled_reason: "package_removed" },
      { id: "sch_0059_team", enabled: true, disabled_reason: null },
    ]);
    expect(
      await query(
        dataDir,
        `SELECT resource_id, actor_type, space_id, after FROM audit_events
         WHERE action = 'package.unshared' ORDER BY resource_id`,
      ),
    ).toEqual(
      [INT_OFF, TEAM_AGENT].map((id) => ({
        resource_id: id,
        actor_type: "system",
        space_id: PERSONAL,
        after: expect.objectContaining({ spaceId: PERSONAL, reason: "personal_space" }),
      })),
    );
    // (c) notifications gone, CHECK validated.
    expect(await query(dataDir, "SELECT 1 FROM notifications")).toEqual([]);
    expect(await constraintValidated(dataDir)).toBe(true);

    const counts = await query(dataDir, COUNTS);
    const again = run(dataDir, true);
    expect(again).toContain(
      "offers created: 0, rows kept by an offer: 0, rows deleted: 0, schedules disabled: 0, notifications deleted: 0",
    );
    expect(await query(dataDir, COUNTS)).toEqual(counts);
  }, 60_000);

  it("a database with nothing to fix is left alone", async () => {
    const dataDir = await database("");
    expect(run(dataDir, true)).toContain(
      "offers created: 0, rows kept by an offer: 0, rows deleted: 0, schedules disabled: 0, notifications deleted: 0",
    );
  }, 60_000);
});
