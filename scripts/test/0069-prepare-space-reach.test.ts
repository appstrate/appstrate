// SPDX-License-Identifier: Apache-2.0

/**
 * Script `0069` on a database at drizzle `0125` (beta.74's last entry, where it runs in production):
 * writes the switched-off rows of the `available` offers and turns them `on_by_default`, merges
 * every adoption of a platform client in an organization into one, widens to the
 * organization a user's connection a space's own client made there, and unflags an
 * auto-provisioned client flagged default, so drizzle `0126`, `0127` and `0128` then apply. What
 * the team axis leaves chosen one by one, the unflagged system rows and a client's former space
 * tier are left as they are, for
 * script `0070` after `0128`: the chain ends with it and the boot guard cleared. The migrations are
 * applied by the platform's own migrators: drizzle's for PostgreSQL, the boot's for PGlite.
 */

import { describe, expect, it } from "bun:test";
import { SQL } from "bun";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { integrationConnections } from "@appstrate/db/schema";
import { PENDING_DATA_SCRIPTS } from "../../apps/api/src/lib/boot-guards/pending-data-scripts.ts";
import { usableInSpace } from "../../apps/api/src/services/connection-reach.ts";
import { describeRequiresPostgres } from "../../apps/api/test/helpers/tier.ts";
import {
  floorDataDir,
  inspectDataDir,
  migrateEmbedded,
  migrateEmbeddedToHead,
  migratePostgres,
  rows,
  runMigrationScript,
  useTempDirs,
} from "./helpers/floor-database.ts";

const SCRIPT = new URL("../migration/0069-prepare-space-reach.ts", import.meta.url).pathname;
const SETTLE = new URL("../migration/0070-settle-space-reach.ts", import.meta.url).pathname;
const SETTLE_ENTRY = PENDING_DATA_SCRIPTS.find((e) => e.after === "0128")!;
const FLOOR = "0125_space_package_oauth_client_defaults";
const RELEASE = "0128_space_reach";
const BELOW_FLOOR = "this database is below the upgrade floor v1.0.0-beta.74";
/** A migrator's refusal: drizzle's names the failed query and keeps the database's error as `cause`. */
const refusal = (error: unknown) => {
  const { message, cause } = error as Error & { cause?: Error };
  return `${message}\n${cause?.message ?? ""}`;
};
const NEW_0126_COLUMN = `SELECT 1 FROM information_schema.columns
  WHERE table_name = 'integration_oauth_clients' AND column_name = 'last_refresh_error'`;

const ORG = "e0000000-0000-4000-8000-000000000069";
const OTHER_ORG = "e0000000-0000-4000-8000-000000000169";
const USER = "usr_0069_owner";
const MEMBER = "usr_0069_member";
const HOME = "spc_0069_home"; // the organization's default space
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
const ON = "@mig0069/on"; // explicitly placed in TEAM, with settings, by USER
const NO_OFFER = "@mig0069/no-offer"; // explicitly placed in TEAM, never offered
const SYS_PLACED = "@mig0069/sys-placed"; // no offer: system integration with beta.74 unflagged rows
// An organization integration homed in HOME. Its platform client is adopted by the organization,
// by its default space and by a team space; TEAM also has a client of its own.
const GMAIL = "@mig0069/gmail";
const ORG_ADOPTION = "e0000000-0000-4000-8000-0000000000a1";
const SPACE_ADOPTION = "e0000000-0000-4000-8000-0000000000a2";
const TEAM_ADOPTION = "e0000000-0000-4000-8000-0000000000a3";
const TEAM_CLIENT = "e0000000-0000-4000-8000-0000000000a4";
// Adoptions in personal spaces, for the merge with no organization adoption.
const MINE_ADOPTION = "e0000000-0000-4000-8000-0000000000a0";
const MEMBER_ADOPTION = "e0000000-0000-4000-8000-0000000000a5";
const CONNECTION = "e0000000-0000-4000-8000-0000000000c1";
const SHARED_ALL = "e0000000-0000-4000-8000-0000000000c2"; // share_all_spaces: one copied share per team space
const PICKED = "e0000000-0000-4000-8000-0000000000c3"; // shared with TEAM one by one
const MADE_IN_TEAM = "e0000000-0000-4000-8000-0000000000c4"; // through TEAM_CLIENT, shared there
const END_USER_ROW = "e0000000-0000-4000-8000-0000000000c5"; // an end user's, through TEAM_CLIENT
const DELEGATED = "e0000000-0000-4000-8000-0000000000c6"; // the member's, in TEAM through ORG_ADOPTION
const END_USER = "eu_0069";
const SETTINGS = '{"values": {"tone": "dry"}, "locked": ["tone"]}';

const FIXTURE = `
  INSERT INTO "user" (id, name, email) VALUES ('${USER}', 'Owner', 'o-0069@test.com'), ('${MEMBER}', 'Member', 'm-0069@test.com');
  INSERT INTO organizations (id, name, slug) VALUES ('${ORG}', 'Mig 0069', 'mig0069'), ('${OTHER_ORG}', 'Other 0069', 'other0069');
  INSERT INTO org_members (org_id, user_id, role) VALUES ('${ORG}', '${USER}', 'owner'), ('${ORG}', '${MEMBER}', 'member');
  INSERT INTO spaces (id, org_id, name, is_default) VALUES ('${HOME}', '${ORG}', 'Home', true), ('${TEAM}', '${ORG}', 'Team', false),
    ('${TEAM_ON}', '${ORG}', 'Team on', false), ('${ELSEWHERE}', '${OTHER_ORG}', 'Elsewhere', true);
  INSERT INTO spaces (id, org_id, name, owner_user_id, visibility) VALUES
    ('${MINE}', '${ORG}', 'Mine', '${USER}', 'private'), ('${MINE_OFF}', '${ORG}', 'Member', '${MEMBER}', 'private');
  INSERT INTO packages (id, org_id, type, home_space_id) VALUES
    ('${SKILL}', '${ORG}', 'skill', '${HOME}'), ('${BARE}', '${ORG}', 'agent', '${HOME}'), ('${ON}', '${ORG}', 'skill', '${HOME}'),
    ('${NO_OFFER}', '${ORG}', 'skill', '${HOME}');
  INSERT INTO packages (id, type, source, draft_manifest) VALUES
    ('${SYS_INT}', 'integration', 'system', '{"name": "${SYS_INT}", "_meta": {}}'),
    ('${RUNTIME_INT}', 'integration', 'system', '{"name": "${RUNTIME_INT}", "_meta": {"dev.appstrate/platform": {}}}'),
    ('${SYS_SKILL}', 'skill', 'system', NULL),
    ('${SYS_PLACED}', 'integration', 'system', '{"name": "${SYS_PLACED}", "_meta": {}}');
  INSERT INTO packages (id, org_id, type, home_space_id) VALUES ('${GMAIL}', '${ORG}', 'integration', '${HOME}');
  INSERT INTO space_packages (space_id, package_id, enabled, placed_by_offer) VALUES
    ('${HOME}', '${SKILL}', true, false), ('${TEAM_ON}', '${SKILL}', true, true), ('${MINE_OFF}', '${SKILL}', false, true),
    ('${MINE}', '${SYS_PLACED}', true, false), ('${TEAM}', '${SYS_PLACED}', true, false), ('${MINE}', '${RUNTIME_INT}', true, false),
    ('${MINE_OFF}', '${SYS_INT}', true, false);
  INSERT INTO space_packages (space_id, package_id, enabled, placed_by_offer, shared_by, input_settings) VALUES
    ('${TEAM}', '${ON}', false, false, '${USER}', '${SETTINGS}'), ('${TEAM}', '${NO_OFFER}', true, false, '${USER}', '${SETTINGS}');
  INSERT INTO org_package_offers (org_id, package_id, mode) VALUES
    ('${ORG}', '${SKILL}', 'available'), ('${ORG}', '${BARE}', 'available'), ('${ORG}', '${SYS_INT}', 'available'),
    ('${ORG}', '${RUNTIME_INT}', 'available'), ('${ORG}', '${SYS_SKILL}', 'available'), ('${ORG}', '${ON}', 'on_by_default');
  INSERT INTO integration_oauth_clients
    (id, org_id, space_id, integration_package_id, auth_key, system_client_ref, client_id, client_secret_encrypted, is_default)
  VALUES
    ('${ORG_ADOPTION}', '${ORG}', NULL, '${GMAIL}', 'primary', 'google', '', '', true),
    ('${SPACE_ADOPTION}', '${ORG}', '${HOME}', '${GMAIL}', 'primary', 'google', '', '', false),
    ('${TEAM_ADOPTION}', '${ORG}', '${TEAM}', '${GMAIL}', 'primary', 'google', '', '', false),
    ('${TEAM_CLIENT}', '${ORG}', '${TEAM}', '${GMAIL}', 'primary', NULL, 'team-app', 'x', false);
  -- TEAM_ON's choice of the default space's adoption is out of place, and rewritten all the same.
  INSERT INTO space_packages (space_id, package_id, enabled, oauth_client_defaults) VALUES
    ('${HOME}', '${GMAIL}', true, '{"primary": "${SPACE_ADOPTION}"}'),
    ('${TEAM}', '${GMAIL}', true, '{"primary": "${TEAM_ADOPTION}"}'),
    ('${TEAM_ON}', '${GMAIL}', true, '{"primary": "${SPACE_ADOPTION}", "other": "${TEAM_ADOPTION}"}');
  INSERT INTO integration_connections
    (id, integration_package_id, auth_key, account_id, org_id, space_id, user_id,
     credentials_encrypted, label, client_ref, needs_reconnection)
  VALUES ('${CONNECTION}', '${GMAIL}', 'primary', 'acct', '${ORG}', '${HOME}', '${USER}',
    'x', 'Gmail', '${SPACE_ADOPTION}', true);
  INSERT INTO integration_connections
    (id, integration_package_id, auth_key, account_id, org_id, space_id, user_id,
     credentials_encrypted, label, share_all_spaces)
  VALUES ('${SHARED_ALL}', '${GMAIL}', 'primary', 'acct-all', '${ORG}', NULL, '${USER}', 'x', 'All', true),
    ('${PICKED}', '${GMAIL}', 'primary', 'acct-picked', '${ORG}', NULL, '${USER}', 'x', 'Picked', false);
  INSERT INTO integration_connections
    (id, integration_package_id, auth_key, account_id, org_id, space_id, user_id,
     credentials_encrypted, label, client_ref)
  VALUES ('${MADE_IN_TEAM}', '${GMAIL}', 'primary', 'acct-team', '${ORG}', '${TEAM}', '${USER}',
    'x', 'Picked', '${TEAM_CLIENT}');
  INSERT INTO end_users (id, space_id, org_id) VALUES ('${END_USER}', '${TEAM}', '${ORG}');
  INSERT INTO integration_connections
    (id, integration_package_id, auth_key, account_id, org_id, space_id, user_id, end_user_id,
     credentials_encrypted, label, client_ref)
  VALUES ('${END_USER_ROW}', '${GMAIL}', 'primary', 'acct-eu', '${ORG}', '${TEAM}', NULL, '${END_USER}',
      'x', 'Picked', '${TEAM_CLIENT}'),
    ('${DELEGATED}', '${GMAIL}', 'primary', 'acct-del', '${ORG}', '${TEAM}', '${MEMBER}', NULL,
      'x', 'Delegated', '${ORG_ADOPTION}');
  INSERT INTO integration_connection_shares (connection_id, org_id, space_id) VALUES
    ('${SHARED_ALL}', '${ORG}', '${HOME}'), ('${SHARED_ALL}', '${ORG}', '${TEAM}'),
    ('${SHARED_ALL}', '${ORG}', '${TEAM_ON}'), ('${PICKED}', '${ORG}', '${TEAM}'),
    ('${MADE_IN_TEAM}', '${ORG}', '${TEAM}');
`;

const tempDir = useTempDirs();
const floorDatabase = (through: string, fixture: string) =>
  floorDataDir({ through, fixture, dir: tempDir("pglite-0069-") });
const run = (dataDir: string, apply: boolean, script = SCRIPT, exitCode = 0) =>
  runMigrationScript(
    script,
    { PGLITE_DATA_DIR: dataDir },
    { apply, cwd: tempDir("cwd-0069-"), exitCode },
  );
const query = (dataDir: string, sql: string) =>
  inspectDataDir(dataDir, (pg) => rows<Record<string, unknown>>(pg, sql));

const sp = (p: string, s: string, enabled: boolean, placed: boolean) => ({
  package_id: p,
  space_id: s,
  enabled,
  placed_by_offer: placed,
});
const off = (pkg: string, space: string, placed: boolean) => sp(pkg, space, false, placed);
const SPACE_PACKAGES = `SELECT package_id, space_id, enabled, placed_by_offer FROM space_packages
  WHERE package_id <> '${GMAIL}' ORDER BY 1, 2`;
const CHOICES = `SELECT space_id, oauth_client_defaults FROM space_packages
  WHERE package_id = '${GMAIL}' ORDER BY space_id`;
const OFFERS = "SELECT package_id, mode FROM org_package_offers ORDER BY package_id";
const OFFER_IDS = [BARE, ON, RUNTIME_INT, SKILL, SYS_INT, SYS_SKILL];
const offers = (mode: (id: string) => string) =>
  OFFER_IDS.map((id) => ({ package_id: id, mode: mode(id) }));
const SUMMARY =
  "offers turned on_by_default: 5, switched-off rows written: 11, adoptions merged: 2, adoptions widened to the organization: 0, connections re-pointed: 1, space choices rewritten: 4, connections widened: 1, auto-provisioned clients unflagged: 0";
const SHARES =
  "SELECT connection_id, space_id FROM integration_connection_shares ORDER BY connection_id, space_id";
const CONNECTIONS = `SELECT id, space_id, origin_space_id, label FROM integration_connections
  WHERE id IN ('${CONNECTION}', '${MADE_IN_TEAM}', '${END_USER_ROW}', '${DELEGATED}') ORDER BY id`;
const UNWIDENED = [
  { id: CONNECTION, space_id: HOME, origin_space_id: null, label: "Gmail" },
  { id: MADE_IN_TEAM, space_id: TEAM, origin_space_id: null, label: "Picked" },
  { id: END_USER_ROW, space_id: TEAM, origin_space_id: null, label: "Picked" },
  { id: DELEGATED, space_id: TEAM, origin_space_id: null, label: "Delegated" },
];
// The merged adoption's row (now the organization's client), the end user's row and the row of
// the organization's client stay in their space.
const WIDENED = UNWIDENED.map((row) =>
  row.id === MADE_IN_TEAM
    ? { ...row, space_id: null, origin_space_id: TEAM, label: "Picked (2)" }
    : row,
);

describe("0069 — prepare the space reach", () => {
  it("a dry run writes nothing; --apply writes the rows, offers, merge and audit; a second --apply writes nothing", async () => {
    const dataDir = await floorDatabase(FLOOR, FIXTURE);
    const before = await query(dataDir, SPACE_PACKAGES);

    const dry = run(dataDir, false);
    expect(dry.slice(0, 2)).toEqual(["0069 — DRY RUN", `database: PGlite at ${dataDir}`]);
    expect(dry).toContain(SUMMARY);
    expect(dry.at(-1)).toContain("DRY RUN — rolled back");
    expect(await query(dataDir, SPACE_PACKAGES)).toEqual(before);
    expect(await query(dataDir, OFFERS)).toEqual(
      offers((id) => (id === ON ? "on_by_default" : "available")),
    );
    expect(await query(dataDir, "SELECT 1 FROM integration_oauth_clients")).toHaveLength(4);
    expect(await query(dataDir, "SELECT 1 FROM audit_events")).toHaveLength(0);
    expect(await query(dataDir, SHARES)).toHaveLength(5);
    expect(await query(dataDir, CONNECTIONS)).toEqual(UNWIDENED);

    const lines = run(dataDir, true);
    expect(lines).toContain(SUMMARY);
    expect(lines).toContain(
      `  ${SKILL} in ${ORG}: available → on_by_default, switched off in 2 space(s): ${MINE}, ${TEAM}`,
    );
    expect(lines).toContain(
      `  ${RUNTIME_INT} in ${ORG}: available → on_by_default, switched off in 0 space(s)`,
    );
    expect(lines).toContain(
      `  connection ${MADE_IN_TEAM} widened from ${TEAM}, relabeled "Picked" → "Picked (2)"`,
    );
    expect(lines.at(-1)).toBe("0069: APPLIED — committed.");

    const all = [HOME, MINE, MINE_OFF, TEAM, TEAM_ON];
    expect(await query(dataDir, SPACE_PACKAGES)).toEqual([
      // The home keeps its answer as its own row, never `placed_by_offer`.
      ...all.map((s) => off(BARE, s, s !== HOME)),
      sp(NO_OFFER, TEAM, true, false),
      // Chosen one by one beside an offer: left for `0070`, after the team axis exists.
      off(ON, TEAM, false),
      // Active by default: an offer never placed it.
      sp(RUNTIME_INT, MINE, true, false),
      // Spaces with a row keep it; the two without get a switched-off row.
      sp(SKILL, HOME, true, false),
      off(SKILL, MINE, true),
      off(SKILL, MINE_OFF, true),
      off(SKILL, TEAM, true),
      sp(SKILL, TEAM_ON, true, true),
      // Not active by default: an offer row in a personal space, an explicit placement in a team
      // space. MINE_OFF's unflagged row is left to `0070`.
      ...all.map((s) =>
        s === MINE_OFF ? sp(SYS_INT, s, true, false) : off(SYS_INT, s, s === MINE),
      ),
      // No offer: left as they are.
      sp(SYS_PLACED, MINE, true, false),
      sp(SYS_PLACED, TEAM, true, false),
    ]);
    expect(
      await query(
        dataDir,
        `SELECT package_id, shared_by, input_settings FROM space_packages
         WHERE space_id = '${TEAM}' AND package_id IN ('${ON}', '${NO_OFFER}') ORDER BY 1`,
      ),
    ).toEqual([
      { package_id: NO_OFFER, shared_by: USER, input_settings: JSON.parse(SETTINGS) },
      { package_id: ON, shared_by: USER, input_settings: JSON.parse(SETTINGS) },
    ]);
    // Beta.74 reads a connection's team spaces from its shares: every one stays, the widened
    // row's included.
    expect(await query(dataDir, SHARES)).toHaveLength(5);
    expect(await query(dataDir, CONNECTIONS)).toEqual(WIDENED);
    expect(
      await query(
        dataDir,
        `SELECT space_id, actor_type, resource_type, before, after FROM audit_events
         WHERE action = 'integration.connection.access_changed'`,
      ),
    ).toEqual([
      {
        space_id: null,
        actor_type: "system",
        resource_type: "integration_connection",
        before: { spaceId: TEAM, label: "Picked" },
        after: {
          spaceId: null,
          originSpaceId: TEAM,
          label: "Picked (2)",
          leftSpaceIds: [],
          enteredSpaceIds: [],
          reason: "upgrade_former_space_client",
        },
      },
    ]);
    // Every offer is now `on_by_default`, so drizzle 0128 applies; the other org is untouched.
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

    // Both space adoptions are merged into the organization's: every choice naming one follows,
    // whatever the space; a client of the space's own is left alone.
    expect(
      await query(dataDir, "SELECT id, space_id FROM integration_oauth_clients ORDER BY id"),
    ).toEqual([
      { id: ORG_ADOPTION, space_id: null },
      { id: TEAM_CLIENT, space_id: TEAM },
    ]);
    expect(
      await query(
        dataDir,
        `SELECT client_ref, needs_reconnection FROM integration_connections WHERE id = '${CONNECTION}'`,
      ),
    ).toEqual([{ client_ref: ORG_ADOPTION, needs_reconnection: true }]);
    expect(await query(dataDir, CHOICES)).toEqual([
      { space_id: HOME, oauth_client_defaults: { primary: ORG_ADOPTION } },
      { space_id: TEAM, oauth_client_defaults: { primary: ORG_ADOPTION } },
      { space_id: TEAM_ON, oauth_client_defaults: { primary: ORG_ADOPTION, other: ORG_ADOPTION } },
    ]);
    expect(
      await query(
        dataDir,
        `SELECT space_id, actor_type, resource_type, resource_id, before, after FROM audit_events
         WHERE action = 'integration.oauth_client.merged' ORDER BY resource_id`,
      ),
    ).toEqual(
      [
        [SPACE_ADOPTION, HOME],
        [TEAM_ADOPTION, TEAM],
      ].map(([id, spaceId]) => ({
        // In the integration's home.
        space_id: HOME,
        actor_type: "system",
        resource_type: "integration",
        resource_id: `${GMAIL}#primary#${id}`,
        before: { spaceId },
        after: { keptClientId: ORG_ADOPTION, systemClientRef: "google" },
      })),
    );
    expect(
      await query(
        dataDir,
        "SELECT org_id, resource_id FROM audit_events WHERE action = 'package.offer_mode_changed' ORDER BY resource_id",
      ),
    ).toEqual(
      [BARE, RUNTIME_INT, SKILL, SYS_INT, SYS_SKILL].map((id) => ({
        org_id: ORG,
        resource_id: id,
      })),
    );

    expect(run(dataDir, true)).toContain(
      "offers turned on_by_default: 0, switched-off rows written: 0, adoptions merged: 0, adoptions widened to the organization: 0, connections re-pointed: 0, space choices rewritten: 0, connections widened: 0, auto-provisioned clients unflagged: 0",
    );
  }, 60_000);

  it("then drizzle 0126–0128 apply, the boot guard refuses until 0070 has settled the team axis, the personal system rows and the former space tier", async () => {
    const dataDir = await floorDatabase(FLOOR, FIXTURE);
    run(dataDir, true);
    await migrateEmbedded(dataDir, RELEASE);
    const CLIENTS = `SELECT id, space_id, all_personal_spaces, all_team_spaces
      FROM integration_oauth_clients ORDER BY id`;
    // `0128` gives every client the whole organization, the former space tier kept for `0070`.
    expect(await query(dataDir, CLIENTS)).toEqual([
      { id: ORG_ADOPTION, space_id: null, all_personal_spaces: true, all_team_spaces: true },
      { id: TEAM_CLIENT, space_id: TEAM, all_personal_spaces: true, all_team_spaces: true },
    ]);
    const pending = () =>
      inspectDataDir(dataDir, (pg) => SETTLE_ENTRY.pending(drizzle({ client: pg })));
    // ON's placement in TEAM, SHARED_ALL's three shares, MINE_OFF's and MINE's unflagged rows,
    // TEAM_CLIENT's tier.
    expect(await pending()).toBe(7);

    const lines = run(dataDir, true, SETTLE);
    expect(lines).toContain(
      "team placements made offer rows: 1, connection shares deleted: 3, offers written: 1, rows deleted: 0, rows flagged: 2, former space-tier clients settled: 1",
    );
    expect(await query(dataDir, CLIENTS)).toEqual([
      { id: ORG_ADOPTION, space_id: null, all_personal_spaces: true, all_team_spaces: true },
      { id: TEAM_CLIENT, space_id: null, all_personal_spaces: false, all_team_spaces: false },
    ]);
    expect(
      await query(dataDir, "SELECT client_id, space_id FROM integration_oauth_client_spaces"),
    ).toEqual([{ client_id: TEAM_CLIENT, space_id: TEAM }]);
    expect(lines.at(-1)).toBe("0070: APPLIED — committed.");
    expect(await pending()).toBe(0);
    expect(await query(dataDir, SHARES)).toEqual([
      { connection_id: PICKED, space_id: TEAM },
      { connection_id: MADE_IN_TEAM, space_id: TEAM },
    ]);
    expect(await query(dataDir, CONNECTIONS)).toEqual(WIDENED);
    expect(
      await query(
        dataDir,
        `SELECT package_id, space_id, enabled, placed_by_offer, shared_by FROM space_packages
         WHERE (package_id IN ('${ON}', '${SYS_PLACED}') OR space_id = '${MINE_OFF}')
           AND package_id <> '${BARE}' ORDER BY 1, 2`,
      ),
    ).toEqual([
      // The team axis covers TEAM: an offer row, switched off as it was.
      { ...off(ON, TEAM, true), shared_by: null },
      { ...off(SKILL, MINE_OFF, true), shared_by: null },
      { ...sp(SYS_INT, MINE_OFF, true, true), shared_by: null },
      // Switched on in a personal space with no offer: offered to every personal space, kept.
      { ...sp(SYS_PLACED, MINE, true, true), shared_by: null },
      { ...sp(SYS_PLACED, TEAM, true, false), shared_by: null },
    ]);
    expect(
      await query(
        dataDir,
        `SELECT resource_id, space_id, before, after FROM audit_events
         WHERE action = 'package.access_changed' AND after->>'reason' = 'upgrade_row_stands_on_offer'
         ORDER BY resource_id, space_id`,
      ),
    ).toEqual([
      // A kept personal row now standing on the offer is audited where it lives.
      {
        resource_id: SYS_INT,
        space_id: MINE_OFF,
        before: { placedByOffer: false },
        after: { placedByOffer: true, reason: "upgrade_row_stands_on_offer" },
      },
      {
        resource_id: SYS_PLACED,
        space_id: MINE,
        before: { placedByOffer: false },
        after: { placedByOffer: true, reason: "upgrade_row_stands_on_offer" },
      },
    ]);
    expect(
      await query(
        dataDir,
        `SELECT resource_id, before, after FROM audit_events
         WHERE action IN ('package.access_changed', 'integration.connection.access_changed')
           AND after->>'reason' IS DISTINCT FROM 'upgrade_row_stands_on_offer'
         ORDER BY resource_id`,
      ),
    ).toEqual([
      {
        resource_id: ON,
        before: { allPersonalSpaces: true, allTeamSpaces: true, spaceIds: [TEAM] },
        after: {
          allPersonalSpaces: true,
          allTeamSpaces: true,
          spaceIds: [],
          leftSpaceIds: [],
          enteredSpaceIds: [],
          reason: "upgrade_axis_covers_team_spaces",
        },
      },
      {
        resource_id: SYS_PLACED,
        before: { allPersonalSpaces: false, allTeamSpaces: false, spaceIds: [] },
        after: {
          allPersonalSpaces: true,
          allTeamSpaces: false,
          spaceIds: [],
          leftSpaceIds: [],
          enteredSpaceIds: [MINE, MINE_OFF],
          reason: "upgrade_kept_personal_rows",
        },
      },
      {
        resource_id: SHARED_ALL,
        before: { allTeamSpaces: true, spaceIds: [HOME, TEAM, TEAM_ON] },
        after: {
          allTeamSpaces: true,
          spaceIds: [],
          leftSpaceIds: [],
          enteredSpaceIds: [],
          reason: "upgrade_axis_covers_team_spaces",
        },
      },
      {
        resource_id: MADE_IN_TEAM,
        before: { spaceId: TEAM, label: "Picked" },
        after: {
          spaceId: null,
          originSpaceId: TEAM,
          label: "Picked (2)",
          leftSpaceIds: [],
          enteredSpaceIds: [],
          reason: "upgrade_former_space_client",
        },
      },
    ]);

    expect(
      await query(
        dataDir,
        `SELECT space_id, resource_id, before, after FROM audit_events
         WHERE action LIKE 'integration.oauth_client.%' AND action <> 'integration.oauth_client.merged'
         ORDER BY action`,
      ),
    ).toEqual([
      {
        space_id: HOME,
        resource_id: `${GMAIL}#primary#${TEAM_CLIENT}`,
        before: { spaceId: TEAM },
        after: {
          allPersonalSpaces: false,
          allTeamSpaces: false,
          spaceIds: [TEAM],
          leftSpaceIds: [],
          // Its integration's home, which the former tier did not serve.
          enteredSpaceIds: [HOME],
          reason: "upgrade_former_space_tier",
        },
      },
      {
        space_id: HOME,
        resource_id: `${GMAIL}#primary#${TEAM_CLIENT}`,
        before: null,
        after: { spaceId: HOME },
      },
    ]);

    // TEAM's client reaches TEAM and its integration's home: the widened row serves there, and
    // follows the client. Today's rule reads the whole chain.
    await migrateEmbeddedToHead(dataDir);
    const usable = (spaceId: string) =>
      inspectDataDir(
        dataDir,
        async (pg) =>
          (
            await drizzle({ client: pg })
              .select({ id: integrationConnections.id })
              .from(integrationConnections)
              .where(
                and(
                  eq(integrationConnections.id, MADE_IN_TEAM),
                  usableInSpace(spaceId, { type: "user", id: USER }),
                ),
              )
          ).length === 1,
      );
    expect(await usable(TEAM)).toBe(true);
    expect(await usable(HOME)).toBe(true);
    expect(await usable(TEAM_ON)).toBe(false);
    await query(
      dataDir,
      `UPDATE integration_oauth_clients SET all_team_spaces = true WHERE id = '${TEAM_CLIENT}'`,
    );
    expect(await usable(TEAM_ON)).toBe(true);
  }, 60_000);

  it("on an embedded database the boot's migrator commits one file at a time: a refused 0128 leaves 0126 and 0127 applied; 0069 then lets 0128 apply", async () => {
    const dataDir = await floorDatabase(FLOOR, FIXTURE);
    const refused = await migrateEmbedded(dataDir, RELEASE).catch((e: unknown) => e);
    expect(refusal(refused)).toContain(
      "5 offer(s) in the retired mode available, 2 platform client adoption(s) beside another of the same client in their organization, 2 member connection(s) scoped to the space whose client minted them, 0 auto-provisioned client(s) flagged default: run scripts/migration/0069-prepare-space-reach.ts",
    );
    const lastApplied = `SELECT hash FROM "__drizzle_migrations" ORDER BY id DESC LIMIT 1`;
    expect(await query(dataDir, lastApplied)).toEqual([{ hash: "0127_space_package_run_size" }]);
    expect(await query(dataDir, NEW_0126_COLUMN)).toHaveLength(1);

    run(dataDir, true);
    await migrateEmbedded(dataDir, RELEASE);
    expect(await query(dataDir, lastApplied)).toEqual([{ hash: RELEASE }]);
    expect(
      await query(dataDir, "SELECT id, space_id FROM integration_oauth_clients ORDER BY id"),
    ).toEqual([
      { id: ORG_ADOPTION, space_id: null },
      { id: TEAM_CLIENT, space_id: TEAM },
    ]);
  }, 60_000);

  it("below the beta.74 floor, 0069 refuses first and writes nothing, and drizzle 0128 names the floor first", async () => {
    const dataDir = await floorDatabase(
      FLOOR,
      `INSERT INTO organizations (id, name, slug) VALUES ('${ORG}', 'Mig 0069', 'mig0069');
      INSERT INTO spaces (id, org_id, name, is_default) VALUES
        ('${HOME}', '${ORG}', 'Home', true), ('${TEAM}', '${ORG}', 'Team', false);
      INSERT INTO packages (id, org_id, type, home_space_id) VALUES ('${SKILL}', '${ORG}', 'skill', '${HOME}');
      INSERT INTO packages (id, type) VALUES ('${GMAIL}', 'integration');
      INSERT INTO org_package_offers (org_id, package_id, mode) VALUES ('${ORG}', '${SKILL}', 'available');
      INSERT INTO integration_oauth_clients
        (id, org_id, space_id, integration_package_id, auth_key, client_id, client_secret_encrypted, is_default)
      VALUES ('${TEAM_ADOPTION}', '${ORG}', '${TEAM}', '${GMAIL}', 'primary', 'team-app', 'x', true);`,
    );
    const floor = `0 auto-provisioned and 1 default OAuth client(s) in a space tier: ${BELOW_FLOOR}`;
    for (const apply of [false, true]) {
      expect(run(dataDir, apply, SCRIPT, 1).at(-1)).toBe(
        `0069: FAILED, nothing committed — ${floor} with its data scripts run (0043 and 0065, at tag v1.0.0-beta.74)`,
      );
    }
    expect(await query(dataDir, OFFERS)).toEqual([{ package_id: SKILL, mode: "available" }]);
    expect(await query(dataDir, "SELECT 1 FROM audit_events")).toHaveLength(0);

    const message = refusal(await migrateEmbedded(dataDir, RELEASE).catch((e: unknown) => e));
    expect(message).toContain(floor);
    expect(message).not.toContain("run scripts/migration/0069");
  }, 60_000);

  it("drizzle 0128 refuses a connection scoped to its client's space alone, until 0069 widens it", async () => {
    const dataDir = await floorDatabase(
      FLOOR,
      `INSERT INTO "user" (id, name, email) VALUES ('${USER}', 'Owner', 'o-0069@test.com');
      INSERT INTO organizations (id, name, slug) VALUES ('${ORG}', 'Mig 0069', 'mig0069');
      INSERT INTO spaces (id, org_id, name, is_default) VALUES
        ('${HOME}', '${ORG}', 'Home', true), ('${TEAM}', '${ORG}', 'Team', false);
      INSERT INTO packages (id, type) VALUES ('${GMAIL}', 'integration');
      INSERT INTO integration_oauth_clients
        (id, org_id, space_id, integration_package_id, auth_key, client_id, client_secret_encrypted)
      VALUES ('${TEAM_ADOPTION}', '${ORG}', '${TEAM}', '${GMAIL}', 'primary', 'team-app', 'x');
      INSERT INTO integration_connections
        (id, integration_package_id, auth_key, account_id, org_id, space_id, user_id,
         credentials_encrypted, label, client_ref)
      VALUES ('${MADE_IN_TEAM}', '${GMAIL}', 'primary', 'acct', '${ORG}', '${TEAM}', '${USER}',
        'x', 'Gmail', '${TEAM_ADOPTION}');`,
    );
    const refused = await migrateEmbedded(dataDir, RELEASE).catch((e: unknown) => e);
    expect(refusal(refused)).toContain(
      "0 offer(s) in the retired mode available, 0 platform client adoption(s) beside another of the same client in their organization, 1 member connection(s) scoped to the space whose client minted them",
    );
    expect(run(dataDir, true).at(-1)).toBe("0069: APPLIED — committed.");
    await migrateEmbedded(dataDir, RELEASE);
    expect(
      await query(dataDir, `SELECT space_id, origin_space_id, label FROM integration_connections`),
    ).toEqual([{ space_id: null, origin_space_id: TEAM, label: "Gmail" }]);
  }, 60_000);

  it("widens two rows of one owner, integration and label from two spaces as the label and its `(2)`", async () => {
    const TEAM_CLIENT = "e0000000-0000-4000-8000-0000000000b1";
    const TEAM_ON_CLIENT = "e0000000-0000-4000-8000-0000000000b2";
    const FIRST = "e0000000-0000-4000-8000-0000000000d1";
    const SECOND = "e0000000-0000-4000-8000-0000000000d2";
    const dataDir = await floorDatabase(
      FLOOR,
      `INSERT INTO "user" (id, name, email) VALUES ('${USER}', 'Owner', 'o-0069@test.com');
      INSERT INTO organizations (id, name, slug) VALUES ('${ORG}', 'Mig 0069', 'mig0069');
      INSERT INTO spaces (id, org_id, name, is_default) VALUES ('${HOME}', '${ORG}', 'Home', true),
        ('${TEAM}', '${ORG}', 'Team', false), ('${TEAM_ON}', '${ORG}', 'Team on', false);
      INSERT INTO packages (id, type) VALUES ('${GMAIL}', 'integration');
      INSERT INTO integration_oauth_clients
        (id, org_id, space_id, integration_package_id, auth_key, client_id, client_secret_encrypted)
      VALUES ('${TEAM_CLIENT}', '${ORG}', '${TEAM}', '${GMAIL}', 'primary', 'team-app', 'x'),
        ('${TEAM_ON_CLIENT}', '${ORG}', '${TEAM_ON}', '${GMAIL}', 'primary', 'team-on-app', 'x');
      INSERT INTO integration_connections
        (id, integration_package_id, auth_key, account_id, org_id, space_id, user_id,
         credentials_encrypted, label, client_ref)
      VALUES ('${FIRST}', '${GMAIL}', 'primary', 'a1', '${ORG}', '${TEAM}', '${USER}', 'x', 'Gmail', '${TEAM_CLIENT}'),
        ('${SECOND}', '${GMAIL}', 'primary', 'a2', '${ORG}', '${TEAM_ON}', '${USER}', 'x', 'Gmail', '${TEAM_ON_CLIENT}');`,
    );
    expect(run(dataDir, true).at(-1)).toBe("0069: APPLIED — committed.");
    expect(
      await query(
        dataDir,
        "SELECT id, space_id, origin_space_id, label FROM integration_connections ORDER BY id",
      ),
    ).toEqual([
      { id: FIRST, space_id: null, origin_space_id: TEAM, label: "Gmail" },
      { id: SECOND, space_id: null, origin_space_id: TEAM_ON, label: "Gmail (2)" },
    ]);
  }, 60_000);

  it("drizzle 0128 refuses an auto-provisioned client flagged default, until 0069 unflags it", async () => {
    const dataDir = await floorDatabase(
      FLOOR,
      `INSERT INTO organizations (id, name, slug) VALUES ('${ORG}', 'Mig 0069', 'mig0069');
      INSERT INTO spaces (id, org_id, name, is_default) VALUES ('${HOME}', '${ORG}', 'Home', true);
      INSERT INTO packages (id, type) VALUES ('${GMAIL}', 'integration');
      INSERT INTO integration_oauth_clients
        (org_id, space_id, integration_package_id, auth_key, client_id, client_secret_encrypted,
         token_endpoint_auth_method, auto_provisioned, issuer, is_default)
      VALUES ('${ORG}', NULL, '${GMAIL}', 'primary', 'auto', '', 'none', true, 'https://as.example.com', true);`,
    );
    const refused = await migrateEmbedded(dataDir, RELEASE).catch((e: unknown) => e);
    expect(refusal(refused)).toContain(
      "1 auto-provisioned client(s) flagged default: run scripts/migration/0069-prepare-space-reach.ts",
    );
    const lines = run(dataDir, true);
    expect(lines).toContain(
      "offers turned on_by_default: 0, switched-off rows written: 0, adoptions merged: 0, adoptions widened to the organization: 0, connections re-pointed: 0, space choices rewritten: 0, connections widened: 0, auto-provisioned clients unflagged: 1",
    );
    expect(lines.at(-1)).toBe("0069: APPLIED — committed.");
    await migrateEmbedded(dataDir, RELEASE);
    expect(await query(dataDir, "SELECT is_default FROM integration_oauth_clients")).toEqual([
      { is_default: false },
    ]);
  }, 60_000);

  it("merges space adoptions with no organization adoption into the lowest id, widened to the organization", async () => {
    const dataDir = await floorDatabase(
      FLOOR,
      `INSERT INTO "user" (id, name, email) VALUES ('${USER}', 'Owner', 'o-0069@test.com'),
        ('${MEMBER}', 'Member', 'm-0069@test.com');
      INSERT INTO organizations (id, name, slug) VALUES ('${ORG}', 'Mig 0069', 'mig0069');
      INSERT INTO spaces (id, org_id, name, is_default) VALUES
        ('${HOME}', '${ORG}', 'Home', true), ('${TEAM}', '${ORG}', 'Team', false);
      INSERT INTO spaces (id, org_id, name, owner_user_id, visibility) VALUES
        ('${MINE}', '${ORG}', 'Mine', '${USER}', 'private'),
        ('${MINE_OFF}', '${ORG}', 'Member', '${MEMBER}', 'private');
      INSERT INTO packages (id, type) VALUES ('${GMAIL}', 'integration');
      INSERT INTO integration_oauth_clients
        (id, org_id, space_id, integration_package_id, auth_key, system_client_ref, client_id, client_secret_encrypted)
      VALUES ('${TEAM_ADOPTION}', '${ORG}', '${TEAM}', '${GMAIL}', 'primary', 'google', '', ''),
        ('${SPACE_ADOPTION}', '${ORG}', '${HOME}', '${GMAIL}', 'primary', 'google', '', ''),
        ('${MINE_ADOPTION}', '${ORG}', '${MINE}', '${GMAIL}', 'primary', 'google', '', ''),
        ('${MEMBER_ADOPTION}', '${ORG}', '${MINE_OFF}', '${GMAIL}', 'primary', 'google', '', '');
      INSERT INTO integration_connections
        (id, integration_package_id, auth_key, account_id, org_id, space_id, user_id,
         credentials_encrypted, label, client_ref)
      VALUES ('${MADE_IN_TEAM}', '${GMAIL}', 'primary', 'acct', '${ORG}', '${TEAM}', '${USER}',
        'x', 'Gmail', '${TEAM_ADOPTION}');`,
    );
    expect(run(dataDir, true)).toContain(
      "offers turned on_by_default: 0, switched-off rows written: 0, adoptions merged: 3, adoptions widened to the organization: 1, connections re-pointed: 1, space choices rewritten: 0, connections widened: 0, auto-provisioned clients unflagged: 0",
    );
    expect(
      await query(dataDir, "SELECT id, space_id FROM integration_oauth_clients ORDER BY id"),
    ).toEqual([{ id: MINE_ADOPTION, space_id: null }]);
    expect(await query(dataDir, "SELECT client_ref FROM integration_connections")).toEqual([
      { client_ref: MINE_ADOPTION },
    ]);
    // An integration with no home: every event is the organization's, so a personal former
    // space is named by its owner.
    const merged = (id: string, before: Record<string, string | null>) => ({
      space_id: null,
      action: "integration.oauth_client.merged",
      resource_id: `${GMAIL}#primary#${id}`,
      before,
      after: { keptClientId: MINE_ADOPTION, systemClientRef: "google" },
    });
    expect(
      await query(
        dataDir,
        "SELECT space_id, action, resource_id, before, after FROM audit_events ORDER BY action, resource_id",
      ),
    ).toEqual([
      {
        space_id: null,
        action: "integration.oauth_client.access_changed",
        resource_id: `${GMAIL}#primary#${MINE_ADOPTION}`,
        before: { spaceId: null, spaceOwnerUserId: USER },
        after: {
          spaceId: null,
          leftSpaceIds: [],
          enteredSpaceIds: [],
          reason: "upgrade_merged_adoptions",
        },
      },
      merged(SPACE_ADOPTION, { spaceId: HOME }),
      merged(TEAM_ADOPTION, { spaceId: TEAM }),
      merged(MEMBER_ADOPTION, { spaceId: null, spaceOwnerUserId: MEMBER }),
    ]);
    await migrateEmbedded(dataDir, RELEASE);
  }, 60_000);

  it("on a database past drizzle 0128 says so and writes nothing", async () => {
    const dataDir = await floorDatabase(FLOOR, "");
    await migrateEmbedded(dataDir, RELEASE);
    const lines = run(dataDir, true);
    expect(lines.at(-1)).toBe(
      "0069: nothing to do — drizzle 0128 is applied (`org_package_offers.mode` is gone).",
    );
    expect(lines.join("\n")).not.toContain("APPLIED");
  }, 60_000);
});

describeRequiresPostgres("0069 — on PostgreSQL", () => {
  it("without it, drizzle's migrator refuses 0128 and leaves the database at 0125, applying 0126–0128 in one transaction; after it, they apply", async () => {
    const name = `mig_0069_${crypto.randomUUID().replaceAll("-", "")}`;
    const admin = new SQL(process.env.DATABASE_URL!);
    await admin.unsafe(`CREATE DATABASE "${name}"`);
    const target = new URL(process.env.DATABASE_URL!);
    target.pathname = `/${name}`;
    const url = target.toString();
    const pg = new SQL(url);
    try {
      await migratePostgres(url, FLOOR);
      await pg.unsafe(FIXTURE);
      const applied = () =>
        pg.unsafe(`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`);
      const [atFloor] = await applied();

      const refused = await migratePostgres(url, RELEASE).catch((e: unknown) => e);
      expect(refusal(refused)).toContain(
        "5 offer(s) in the retired mode available, 2 platform client adoption(s) beside another of the same client in their organization, 2 member connection(s) scoped to the space whose client minted them, 0 auto-provisioned client(s) flagged default: run scripts/migration/0069-prepare-space-reach.ts",
      );
      expect(await applied()).toEqual([atFloor]);
      expect(await pg.unsafe(NEW_0126_COLUMN)).toHaveLength(0);

      const lines = runMigrationScript(
        SCRIPT,
        { DATABASE_URL: url },
        { apply: true, cwd: tempDir("cwd-0069-") },
      );
      expect(lines).toContain(SUMMARY);
      await migratePostgres(url, RELEASE);
      expect(await applied()).toEqual([{ n: atFloor.n + 3 }]);
      expect(
        await pg.unsafe("SELECT id, space_id FROM integration_oauth_clients ORDER BY id"),
      ).toEqual([
        { id: ORG_ADOPTION, space_id: null },
        { id: TEAM_CLIENT, space_id: TEAM },
      ]);
    } finally {
      await pg.close();
      await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.close();
    }
  }, 120_000);
});
