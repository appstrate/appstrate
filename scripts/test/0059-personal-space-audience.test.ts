// SPDX-License-Identifier: Apache-2.0

/**
 * Script `0059` on the schema it runs against: the journal through the floor `v1.0.0-beta.74`
 * (`0125`), where an offer still has a `mode`. The script is run as an operator runs it, a
 * process on a `PGLITE_DATA_DIR`, since the test database holds the current schema. A personal
 * space keeps only what its organization offers.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { journalPGlite } from "../../apps/api/test/helpers/journal.ts";

const SCRIPT = new URL("../migration/0059-personal-space-audience.ts", import.meta.url).pathname;
/** The last migration of the floor release: the script runs before upgrading past it. */
const FLOOR = "0125_space_package_oauth_client_defaults";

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
  INSERT INTO "user" (id, name, email) VALUES ('${USER}', 'Owner', 'owner-0059@test.com');
  INSERT INTO organizations (id, name, slug) VALUES ('${ORG}', 'Mig 0059', 'mig0059');
  INSERT INTO org_members (org_id, user_id, role) VALUES ('${ORG}', '${USER}', 'owner');
  INSERT INTO spaces (id, org_id, name, is_default) VALUES
    ('${HOME}', '${ORG}', 'Home', true), ('${TEAM}', '${ORG}', 'Team', false);
  INSERT INTO spaces (id, org_id, name, owner_user_id, visibility)
    VALUES ('${PERSONAL}', '${ORG}', 'Mine', '${USER}', 'private');
  INSERT INTO packages (id, org_id, type, home_space_id) VALUES
    ('${TEAM_AGENT}', '${ORG}', 'agent', '${HOME}'),
    ('${OWN_AGENT}', '${ORG}', 'agent', '${PERSONAL}'),
    ('${OFFERED}', '${ORG}', 'skill', '${HOME}'),
    ('${INT_ON}', '${ORG}', 'integration', '${HOME}'),
    ('${INT_OFF}', '${ORG}', 'integration', '${HOME}');
  INSERT INTO packages (id, type, source) VALUES ('${SYSTEM}', 'skill', 'system');
  INSERT INTO org_package_offers (org_id, package_id, mode) VALUES ('${ORG}', '${OFFERED}', 'available');
`;

const LEGACY = `
  INSERT INTO space_packages (space_id, package_id, enabled, shared_by) VALUES
    ('${PERSONAL}', '${OWN_AGENT}', true, NULL),
    ('${PERSONAL}', '${OFFERED}', true, NULL),
    ('${PERSONAL}', '${SYSTEM}', true, NULL),
    ('${PERSONAL}', '${INT_ON}', true, NULL),
    ('${PERSONAL}', '${INT_OFF}', false, NULL),
    ('${PERSONAL}', '${TEAM_AGENT}', true, '${USER}'),
    ('${TEAM}', '${TEAM_AGENT}', true, NULL),
    ('${TEAM}', '${INT_ON}', true, NULL);
  INSERT INTO package_schedules (id, package_id, org_id, space_id, user_id, cron_expression) VALUES
    ('sch_0059_personal', '${TEAM_AGENT}', '${ORG}', '${PERSONAL}', '${USER}', '0 * * * *'),
    ('sch_0059_team', '${TEAM_AGENT}', '${ORG}', '${TEAM}', '${USER}', '0 * * * *');
`;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const tempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

/** A data directory at the floor schema holding the base fixture, plus the legacy state if asked. */
async function floorDatabase(legacy: boolean): Promise<string> {
  const pg = await journalPGlite({ through: FLOOR });
  try {
    await pg.exec(BASE);
    if (legacy) {
      await pg.exec(LEGACY);
      // A database where the script has not run still holds the retired kind under a CHECK left
      // NOT VALID: re-state the floor's CHECK that way around one such row.
      const { rows } = await pg.query<{ def: string }>(
        "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'notifications_type_valid'",
      );
      await pg.exec(`
        ALTER TABLE notifications DROP CONSTRAINT notifications_type_valid;
        INSERT INTO notifications (org_id, space_id, recipient_type, recipient_id, type)
          VALUES ('${ORG}', '${PERSONAL}', 'user', '${USER}', 'package_shared');
        ALTER TABLE notifications ADD CONSTRAINT notifications_type_valid ${rows[0]!.def} NOT VALID;
      `);
    }
    const dataDir = tempDir("pglite-0059-");
    const seeded = new PGlite(dataDir, { loadDataDir: await pg.dumpDataDir() });
    await seeded.close();
    return dataDir;
  } finally {
    await pg.close();
  }
}

/** Run the script on `dataDir` as an operator does; its stdout lines. */
function runScript(dataDir: string, apply: boolean): string[] {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => k !== "DATABASE_URL" && k !== "PGLITE_DATA_DIR"),
  );
  // A directory with no `.env`, so Bun loads none into the script.
  const proc = Bun.spawnSync(["bun", SCRIPT, ...(apply ? ["--apply"] : [])], {
    cwd: tempDir("cwd-0059-"),
    env: { ...env, PGLITE_DATA_DIR: dataDir },
  });
  const lines = proc.stdout.toString().trimEnd().split("\n");
  expect({ exitCode: proc.exitCode, lines }).toMatchObject({ exitCode: 0 });
  return lines;
}

async function inspect<T>(dataDir: string, read: (pg: PGlite) => Promise<T>): Promise<T> {
  const pg = new PGlite(dataDir);
  try {
    return await read(pg);
  } finally {
    await pg.close();
  }
}

const rows = async <R>(pg: PGlite, query: string) => (await pg.query<R>(query)).rows;

/** The rows the script fixes, plus the notifications of the retired kind. */
const PENDING = `
  SELECT (
    SELECT count(*) FROM space_packages sp
      JOIN spaces s ON s.id = sp.space_id AND s.owner_user_id IS NOT NULL
      JOIN packages p ON p.id = sp.package_id
      WHERE p.org_id IS NOT NULL
        AND p.org_id = s.org_id
        AND sp.space_id IS DISTINCT FROM p.home_space_id
        AND (sp.placed_by_offer = false OR NOT EXISTS (SELECT 1 FROM org_package_offers o
          WHERE o.org_id = s.org_id AND o.package_id = p.id))
  )::int + (SELECT count(*) FROM notifications WHERE type = 'package_shared')::int AS pending`;

const SUMMARY_NOTHING =
  "offers created: 0, rows kept by an offer: 0, rows deleted: 0, schedules disabled: 0, notifications deleted: 0";

describe("0059 — personal spaces take the org offer only", () => {
  it("a dry run writes nothing", async () => {
    const dataDir = await floorDatabase(true);
    const lines = runScript(dataDir, false);
    expect(lines[0]).toBe("0059 — DRY RUN");
    expect(lines[1]).toBe(`database: PGlite at ${dataDir}`);
    expect(lines).toContain(`  offered ${INT_ON} to ${ORG}: available`);
    expect(lines).toContain(
      "offers created: 1, rows kept by an offer: 2, rows deleted: 2, schedules disabled: 1, notifications deleted: 1",
    );
    expect(lines.at(-1)).toContain("DRY RUN");
    await inspect(dataDir, async (pg) => {
      expect(await rows(pg, "SELECT package_id FROM org_package_offers")).toHaveLength(1);
      expect(
        await rows(pg, `SELECT 1 FROM space_packages WHERE space_id = '${PERSONAL}'`),
      ).toHaveLength(6);
      expect(await rows(pg, "SELECT 1 FROM notifications")).toHaveLength(1);
      expect(
        await rows(
          pg,
          "SELECT convalidated FROM pg_constraint WHERE conname = 'notifications_type_valid'",
        ),
      ).toEqual([{ convalidated: false }]);
      expect(await rows(pg, PENDING)).toEqual([{ pending: 5 }]);
    });
  }, 60_000);

  it("--apply offers the enabled integration, deletes the rest, and a second --apply writes nothing", async () => {
    const dataDir = await floorDatabase(true);
    const lines = runScript(dataDir, true);
    expect(lines).toContain(`  offered ${INT_ON} to ${ORG}: available`);
    expect(lines).toContain(
      `  deleted ${INT_OFF} → ${PERSONAL}: enabled=false, schedules disabled: 0`,
    );
    expect(lines).toContain(
      `  deleted ${TEAM_AGENT} → ${PERSONAL}: enabled=true, schedules disabled: 1`,
    );
    expect(lines).toContain(
      "offers created: 1, rows kept by an offer: 2, rows deleted: 2, schedules disabled: 1, notifications deleted: 1",
    );
    expect(lines.at(-1)).toBe("0059: APPLIED — committed.");

    const audits = await inspect(dataDir, async (pg) => {
      // (a) the offer, with its audit; both rows an offer keeps go with it from now on.
      expect(
        await rows(
          pg,
          `SELECT mode, offered_by FROM org_package_offers WHERE package_id = '${INT_ON}'`,
        ),
      ).toEqual([{ mode: "available", offered_by: null }]);
      expect(
        await rows(
          pg,
          "SELECT actor_type, resource_id, after FROM audit_events WHERE action = 'package.offered_to_org'",
        ),
      ).toEqual([
        {
          actor_type: "system",
          resource_id: INT_ON,
          after: { orgId: ORG, mode: "available", reason: "personal_space_audience" },
        },
      ]);
      expect(
        await rows(
          pg,
          `SELECT package_id, placed_by_offer, shared_by FROM space_packages
           WHERE space_id = '${PERSONAL}' ORDER BY package_id`,
        ),
      ).toEqual([
        { package_id: INT_ON, placed_by_offer: true, shared_by: null },
        { package_id: OFFERED, placed_by_offer: true, shared_by: null },
        { package_id: OWN_AGENT, placed_by_offer: false, shared_by: null },
        { package_id: SYSTEM, placed_by_offer: false, shared_by: null },
      ]);
      // (b) the team space is left alone; the personal schedule is disabled, the team one is not.
      expect(
        await rows(
          pg,
          `SELECT package_id FROM space_packages WHERE space_id = '${TEAM}' ORDER BY package_id`,
        ),
      ).toEqual([{ package_id: INT_ON }, { package_id: TEAM_AGENT }]);
      expect(
        await rows(
          pg,
          "SELECT space_id, enabled, disabled_reason FROM package_schedules ORDER BY space_id",
        ),
      ).toEqual([
        { space_id: PERSONAL, enabled: false, disabled_reason: "package_removed" },
        { space_id: TEAM, enabled: true, disabled_reason: null },
      ]);
      expect(
        await rows(
          pg,
          `SELECT actor_type, space_id, resource_id, after FROM audit_events
           WHERE action = 'package.unshared' ORDER BY resource_id`,
        ),
      ).toEqual([
        {
          actor_type: "system",
          space_id: PERSONAL,
          resource_id: INT_OFF,
          after: { spaceId: PERSONAL, reason: "personal_space" },
        },
        {
          actor_type: "system",
          space_id: PERSONAL,
          resource_id: TEAM_AGENT,
          after: { spaceId: PERSONAL, reason: "personal_space" },
        },
      ]);
      // (c) notifications gone, CHECK validated, nothing left to fix.
      expect(await rows(pg, "SELECT 1 FROM notifications")).toEqual([]);
      expect(
        await rows(
          pg,
          "SELECT convalidated FROM pg_constraint WHERE conname = 'notifications_type_valid'",
        ),
      ).toEqual([{ convalidated: true }]);
      expect(await rows(pg, PENDING)).toEqual([{ pending: 0 }]);
      return (await rows(pg, "SELECT 1 FROM audit_events")).length;
    });

    expect(runScript(dataDir, true)).toContain(SUMMARY_NOTHING);
    await inspect(dataDir, async (pg) => {
      expect(await rows(pg, "SELECT 1 FROM audit_events")).toHaveLength(audits);
      expect(await rows(pg, PENDING)).toEqual([{ pending: 0 }]);
    });
  }, 60_000);

  it("a database with nothing to fix is left as it is", async () => {
    const dataDir = await floorDatabase(false);
    expect(runScript(dataDir, true)).toContain(SUMMARY_NOTHING);
    await inspect(dataDir, async (pg) => {
      expect(await rows(pg, "SELECT 1 FROM audit_events")).toEqual([]);
      expect(await rows(pg, PENDING)).toEqual([{ pending: 0 }]);
    });
  }, 60_000);
});
