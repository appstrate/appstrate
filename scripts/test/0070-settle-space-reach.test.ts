// SPDX-License-Identifier: Apache-2.0

/**
 * Script `0070` against the test database (drizzle `0128` applied): an explicit team placement the
 * offer's team axis covers becomes an offer row, a team share of a connection whose axis covers it
 * is deleted, a system integration switched on in a personal space with no offer is offered to
 * every personal space and kept, a switched-off one nothing reaches is deleted, the other unflagged
 * rows are flagged, a client's former space tier becomes its reach, every space keeps the default
 * client it resolved, and the boot guard clears. The chain from beta.74's schema is
 * `0069-prepare-space-reach.test.ts`.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { sql } from "drizzle-orm";
import { db, toRows } from "@appstrate/db/client";
import { runSettleSpaceReach } from "../migration/0070-settle-space-reach.ts";
import {
  assertNoPendingDataScripts,
  PENDING_DATA_SCRIPTS,
} from "../../apps/api/src/lib/boot-guards/pending-data-scripts.ts";
import { isPackageActiveHere } from "../../apps/api/src/services/space-packages.ts";
import { resolveSpaceDefaults } from "../../apps/api/src/services/oauth-clients.ts";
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
// Organization packages homed in DEFAULT, each placed explicitly in TEAM:
const TEAM_AXIS = "@mig0070/team-axis"; // offered to every team space only
const PERSONAL_AXIS = "@mig0070/personal-axis"; // offered to every personal space only
const GMAIL = "@mig0070/gmail"; // offered to every personal space
const OWN_INT = "@mig0070/own-int"; // an organization integration homed in TEAM_BARE
const THEIR_INT = "@mig0070/their-int"; // an organization integration homed in THEIRS
// Clients of a former space tier (`0128` gave them both axes), and one of the organization's tier.
const C_TEAM = "e0000000-0000-4000-8000-0000000000a1";
const C_MINE = "e0000000-0000-4000-8000-0000000000a2";
const C_HOME = "e0000000-0000-4000-8000-0000000000a3";
const C_ORG = "e0000000-0000-4000-8000-0000000000a4";
// Former tiers outside their integration's home: settled, they reach that home too.
const C_OWN_TEAM = "e0000000-0000-4000-8000-0000000000a5";
const C_OWN_MINE = "e0000000-0000-4000-8000-0000000000a6";
const C_THEIR_MINE = "e0000000-0000-4000-8000-0000000000a7"; // its home is a personal space
const CLIENTS = `SELECT id, space_id, all_personal_spaces, all_team_spaces
  FROM integration_oauth_clients ORDER BY id`;
const ALL_TEAMS = "e0000000-0000-4000-8000-0000000000c1"; // all_team_spaces, a copied share in TEAM
const PICKED = "e0000000-0000-4000-8000-0000000000c2"; // shared with TEAM one by one
const SHARES =
  "SELECT connection_id, space_id FROM integration_connection_shares ORDER BY connection_id, space_id";

const kept = (spaceId: string, integrationId: string, clientId: string) => ({
  orgId: ORG,
  spaceId,
  integrationId,
  authKey: "primary",
  clientId,
});
const lines: string[] = [];
const run = (apply: boolean) => runSettleSpaceReach({ apply, out: (l) => lines.push(l) });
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

describe("0070 — settle the space reach", () => {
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
      INSERT INTO packages (id, org_id, type, home_space_id) VALUES
        ('${TEAM_AXIS}', '${ORG}', 'skill', '${DEFAULT}'), ('${PERSONAL_AXIS}', '${ORG}', 'skill', '${DEFAULT}');
      INSERT INTO packages (id, type) VALUES ('${GMAIL}', 'integration');
      INSERT INTO packages (id, org_id, type, home_space_id) VALUES ('${OWN_INT}', '${ORG}', 'integration', '${TEAM_BARE}'),
        ('${THEIR_INT}', '${ORG}', 'integration', '${THEIRS}');
      INSERT INTO integration_oauth_clients
        (id, org_id, space_id, all_personal_spaces, all_team_spaces, integration_package_id, auth_key,
         client_id, client_secret_encrypted)
      VALUES ('${C_TEAM}', '${ORG}', '${TEAM}', true, true, '${GMAIL}', 'primary', 'team-app', 'x'),
        ('${C_MINE}', '${ORG}', '${MINE}', true, true, '${GMAIL}', 'primary', 'mine-app', 'x'),
        ('${C_HOME}', '${ORG}', '${TEAM_BARE}', true, true, '${OWN_INT}', 'primary', 'home-app', 'x'),
        ('${C_ORG}', '${ORG}', NULL, true, true, '${GMAIL}', 'primary', 'org-app', 'x'),
        ('${C_OWN_TEAM}', '${ORG}', '${TEAM}', true, true, '${OWN_INT}', 'primary', 'own-team-app', 'x'),
        ('${C_OWN_MINE}', '${ORG}', '${MINE}', true, true, '${OWN_INT}', 'primary', 'own-mine-app', 'x'),
        ('${C_THEIR_MINE}', '${ORG}', '${MINE}', true, true, '${THEIR_INT}', 'primary', 'their-mine-app', 'x');
      INSERT INTO space_packages (space_id, package_id, enabled, placed_by_offer, shared_by) VALUES
        ('${TEAM}', '${TEAM_AXIS}', false, false, '${OWNER}'), ('${TEAM}', '${PERSONAL_AXIS}', true, false, '${OWNER}');
      INSERT INTO integration_connections
        (id, integration_package_id, auth_key, account_id, org_id, space_id, user_id,
         credentials_encrypted, label, all_team_spaces)
      VALUES ('${ALL_TEAMS}', '${GMAIL}', 'primary', 'acct-all', '${ORG}', NULL, '${OWNER}', 'x', 'All', true),
        ('${PICKED}', '${GMAIL}', 'primary', 'acct-picked', '${ORG}', NULL, '${OWNER}', 'x', 'Picked', false);
      INSERT INTO integration_connection_shares (connection_id, org_id, space_id) VALUES
        ('${ALL_TEAMS}', '${ORG}', '${TEAM}'), ('${ALL_TEAMS}', '${ORG}', '${MINE}'),
        ('${PICKED}', '${ORG}', '${TEAM}');
      INSERT INTO space_packages (space_id, package_id, enabled, placed_by_offer, oauth_client_defaults) VALUES
        ('${MINE}', '${KEPT}', true, false, '{"primary": "e0000000-0000-4000-8000-0000000000a1"}');
      INSERT INTO space_packages (space_id, package_id, enabled, placed_by_offer) VALUES
        ('${THEIRS}', '${KEPT}', false, false), ('${TEAM}', '${KEPT}', true, false),
        ('${MINE}', '${OFFERED}', true, false), ('${THEIRS}', '${OFF_ONLY}', false, false),
        ('${MINE}', '${RUNTIME}', true, false);
      INSERT INTO org_package_offers (org_id, package_id, all_personal_spaces, all_team_spaces)
        VALUES ('${ORG}', '${OFFERED}', true, true), ('${ORG}', '${TEAM_AXIS}', false, true),
          ('${ORG}', '${PERSONAL_AXIS}', true, false), ('${ORG}', '${GMAIL}', true, false)`;
    for (const statement of fixture.split(";")) await db.execute(sql.raw(statement));
  });

  it("a dry run writes nothing", async () => {
    expect(await pending()).toBe(12);
    const before = await query(SPACE_PACKAGES);
    const dry = await run(false);
    expect(lines.at(-1)).toContain("DRY RUN");
    expect(dry.offered).toEqual([{ orgId: ORG, packageId: KEPT }]);
    expect(dry.placements).toEqual([{ orgId: ORG, subjectId: TEAM_AXIS, spaceIds: [TEAM] }]);
    expect(dry.shares).toEqual([{ orgId: ORG, subjectId: ALL_TEAMS, spaceIds: [TEAM] }]);
    const client = (
      clientId: string,
      integrationId: string,
      spaceId: string,
      reach: "home" | "chosen" | "personal",
    ) => ({ orgId: ORG, clientId, integrationId, authKey: "primary", spaceId, reach });
    expect(dry.clients).toEqual([
      client(C_TEAM, GMAIL, TEAM, "chosen"),
      client(C_MINE, GMAIL, MINE, "personal"),
      client(C_HOME, OWN_INT, TEAM_BARE, "home"),
      client(C_OWN_TEAM, OWN_INT, TEAM, "chosen"),
      client(C_OWN_MINE, OWN_INT, MINE, "personal"),
      client(C_THEIR_MINE, THEIR_INT, MINE, "personal"),
    ]);
    // The operator sees, before --apply, every client that will serve every personal space.
    const listed = lines.indexOf(
      "clients settled with all_personal_spaces (every member's personal space; only an organization administrator governs them):",
    );
    expect(lines.slice(listed + 1, listed + 4)).toEqual(
      [
        [C_MINE, GMAIL],
        [C_OWN_MINE, OWN_INT],
        [C_THEIR_MINE, THEIR_INT],
      ].map(
        ([id, integration]) =>
          `  client ${id} in ${ORG}: integration ${integration}, auth primary, former space ${MINE}`,
      ),
    );
    expect((await query<{ space_id: string | null }>(CLIENTS)).map((c) => c.space_id)).toEqual([
      TEAM,
      MINE,
      TEAM_BARE,
      null,
      TEAM,
      MINE,
      MINE,
    ]);
    expect(await query(SPACE_PACKAGES)).toEqual(before);
    expect(await query(SHARES)).toHaveLength(3);
    expect(await query("SELECT 1 FROM org_package_offers")).toHaveLength(4);
    // Where a settled client would change a space's default, the dry run says it keeps it.
    expect(dry.defaults).toEqual({
      preserved: [
        kept(NONE, GMAIL, C_ORG),
        kept(THEIRS, GMAIL, C_ORG),
        kept(TEAM_BARE, OWN_INT, C_HOME),
      ],
      lost: [],
    });
    expect(lines).toContain(
      `  space ${TEAM_BARE} keeps client ${C_HOME} as its default for ${OWN_INT} auth primary, written as its own choice`,
    );
    expect(await pending()).toBe(12);
  });

  it("--apply settles the team axis, keeps and serves the never-offered row, deletes the switched-off one nothing reaches, flags the rest", async () => {
    await run(true);
    expect(lines).toContain(
      "team placements made offer rows: 1, connection shares deleted: 1, offers written: 1, rows deleted: 1, rows flagged: 3, former space-tier clients settled: 6, space defaults kept as a choice: 3, space defaults lost: 0",
    );
    expect(lines.at(-1)).toBe("0070: APPLIED — committed.");
    expect(await query(SPACE_PACKAGES)).toEqual([
      // A space keeping its default takes the row the app would write for its choice.
      sp(GMAIL, NONE, true, true),
      sp(GMAIL, THEIRS, true, true),
      sp(KEPT, MINE, true, true),
      sp(KEPT, TEAM, true, false),
      sp(KEPT, THEIRS, false, true),
      sp(OFFERED, MINE, true, true),
      sp(OWN_INT, TEAM_BARE, false, false),
      // The personal axis covers no team space: still chosen one by one.
      sp(PERSONAL_AXIS, TEAM, true, false),
      sp(RUNTIME, MINE, true, false),
      // The team axis covers TEAM: an offer row, switched off as it was.
      sp(TEAM_AXIS, TEAM, false, true),
    ]);
    expect(
      await query(
        `SELECT package_id, shared_by FROM space_packages WHERE space_id = '${TEAM}' AND shared_by IS NOT NULL ORDER BY 1`,
      ),
    ).toEqual([{ package_id: PERSONAL_AXIS, shared_by: OWNER }]);
    // The copied team share is gone; a personal share, which the team axis does not cover, and the
    // share chosen one by one stay.
    expect(await query(SHARES)).toEqual([
      { connection_id: ALL_TEAMS, space_id: MINE },
      { connection_id: PICKED, space_id: TEAM },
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
      { package_id: GMAIL, all_personal_spaces: true, all_team_spaces: false, offered_by: null },
      { package_id: KEPT, all_personal_spaces: true, all_team_spaces: false, offered_by: null },
      { package_id: OFFERED, all_personal_spaces: true, all_team_spaces: true, offered_by: null },
      {
        package_id: PERSONAL_AXIS,
        all_personal_spaces: true,
        all_team_spaces: false,
        offered_by: null,
      },
      {
        package_id: TEAM_AXIS,
        all_personal_spaces: false,
        all_team_spaces: true,
        offered_by: null,
      },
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
        "SELECT org_id, space_id, actor_type, action, resource_id, before, after FROM audit_events WHERE action NOT LIKE 'integration.oauth_client.%' AND action <> 'integration.default_client.set' ORDER BY resource_id, action, space_id NULLS FIRST",
      ),
    ).toEqual([
      {
        org_id: ORG,
        space_id: null,
        actor_type: "system",
        action: "package.access_changed",
        resource_id: KEPT,
        // A system package names no space, whatever team space places it.
        before: { allPersonalSpaces: false, allTeamSpaces: false, spaceIds: [] },
        after: {
          allPersonalSpaces: true,
          allTeamSpaces: false,
          spaceIds: [],
          leftSpaceIds: [],
          enteredSpaceIds: [MINE, NONE, THEIRS],
          reason: "upgrade_kept_personal_rows",
        },
      },
      ...[MINE, NONE, THEIRS].map((spaceId) => ({
        org_id: ORG,
        space_id: spaceId,
        actor_type: "system",
        action: "package.space_entered",
        resource_id: KEPT,
        before: null,
        after: { spaceId },
      })),
      {
        org_id: ORG,
        space_id: DEFAULT,
        actor_type: "system",
        action: "package.access_changed",
        resource_id: TEAM_AXIS,
        before: { allPersonalSpaces: false, allTeamSpaces: true, spaceIds: [TEAM] },
        after: {
          allPersonalSpaces: false,
          allTeamSpaces: true,
          spaceIds: [],
          leftSpaceIds: [],
          enteredSpaceIds: [],
          reason: "upgrade_axis_covers_team_spaces",
        },
      },
      {
        org_id: ORG,
        space_id: null,
        actor_type: "system",
        action: "integration.connection.access_changed",
        resource_id: ALL_TEAMS,
        before: { allTeamSpaces: true, spaceIds: [TEAM] },
        after: {
          allTeamSpaces: true,
          spaceIds: [],
          leftSpaceIds: [],
          enteredSpaceIds: [],
          reason: "upgrade_axis_covers_team_spaces",
        },
      },
    ]);

    // A client of a team space chooses it, of a personal space reaches every personal space, of
    // its integration's home reaches it implicitly; the organization's is left as it is.
    expect(await query(CLIENTS)).toEqual([
      { id: C_TEAM, space_id: null, all_personal_spaces: false, all_team_spaces: false },
      { id: C_MINE, space_id: null, all_personal_spaces: true, all_team_spaces: false },
      { id: C_HOME, space_id: null, all_personal_spaces: false, all_team_spaces: false },
      { id: C_ORG, space_id: null, all_personal_spaces: true, all_team_spaces: true },
      { id: C_OWN_TEAM, space_id: null, all_personal_spaces: false, all_team_spaces: false },
      { id: C_OWN_MINE, space_id: null, all_personal_spaces: true, all_team_spaces: false },
      { id: C_THEIR_MINE, space_id: null, all_personal_spaces: true, all_team_spaces: false },
    ]);
    expect(
      await query(
        "SELECT client_id, space_id FROM integration_oauth_client_spaces ORDER BY client_id",
      ),
    ).toEqual([
      { client_id: C_TEAM, space_id: TEAM },
      { client_id: C_OWN_TEAM, space_id: TEAM },
    ]);
    const settled = (spaceIds: string[], personal: boolean, entered: string[]) => ({
      allPersonalSpaces: personal,
      allTeamSpaces: false,
      spaceIds,
      leftSpaceIds: [],
      enteredSpaceIds: entered,
      reason: "upgrade_former_space_tier",
    });
    expect(
      await query(
        "SELECT space_id, actor_type, action, resource_id, before, after FROM audit_events WHERE action LIKE 'integration.oauth_client.%' ORDER BY action, resource_id, space_id",
      ),
    ).toEqual([
      {
        space_id: null,
        actor_type: "system",
        action: "integration.oauth_client.access_changed",
        resource_id: `${GMAIL}#primary#${C_TEAM}`,
        before: { spaceId: TEAM },
        after: settled([TEAM], false, []),
      },
      {
        space_id: null,
        actor_type: "system",
        action: "integration.oauth_client.access_changed",
        resource_id: `${GMAIL}#primary#${C_MINE}`,
        // A personal former space is named by its owner.
        before: { spaceId: null, spaceOwnerUserId: OWNER },
        after: settled([], true, [NONE, THEIRS]),
      },
      {
        // In its integration's home.
        space_id: TEAM_BARE,
        actor_type: "system",
        action: "integration.oauth_client.access_changed",
        resource_id: `${OWN_INT}#primary#${C_HOME}`,
        before: { spaceId: TEAM_BARE },
        after: settled([], false, []),
      },
      // Settled outside its integration's home, a client enters that home too.
      {
        space_id: TEAM_BARE,
        actor_type: "system",
        action: "integration.oauth_client.access_changed",
        resource_id: `${OWN_INT}#primary#${C_OWN_TEAM}`,
        before: { spaceId: TEAM },
        after: settled([TEAM], false, [TEAM_BARE]),
      },
      {
        space_id: TEAM_BARE,
        actor_type: "system",
        action: "integration.oauth_client.access_changed",
        resource_id: `${OWN_INT}#primary#${C_OWN_MINE}`,
        before: { spaceId: null, spaceOwnerUserId: OWNER },
        after: settled([], true, [NONE, TEAM_BARE, THEIRS]),
      },
      {
        // A personal home is one of the personal spaces the axis enters, named once.
        space_id: THEIRS,
        actor_type: "system",
        action: "integration.oauth_client.access_changed",
        resource_id: `${THEIR_INT}#primary#${C_THEIR_MINE}`,
        before: { spaceId: null, spaceOwnerUserId: OWNER },
        after: settled([], true, [NONE, THEIRS]),
      },
      ...(
        [
          [`${GMAIL}#primary#${C_MINE}`, [NONE, THEIRS]],
          [`${OWN_INT}#primary#${C_OWN_TEAM}`, [TEAM_BARE]],
          [`${OWN_INT}#primary#${C_OWN_MINE}`, [NONE, TEAM_BARE, THEIRS]],
          [`${THEIR_INT}#primary#${C_THEIR_MINE}`, [NONE, THEIRS]],
        ] as const
      ).flatMap(([resourceId, spaceIds]) =>
        spaceIds.map((spaceId) => ({
          space_id: spaceId,
          actor_type: "system",
          action: "integration.oauth_client.space_entered",
          resource_id: resourceId,
          before: null,
          after: { spaceId },
        })),
      ),
    ]);
    // Each space whose default a settled client would change keeps the one it resolved before
    // (C_HOME alone reached TEAM_BARE, C_ORG alone NONE and THEIRS), as its own choice.
    expect(
      await query(
        "SELECT space_id, actor_type, resource_id, before, after FROM audit_events WHERE action = 'integration.default_client.set' ORDER BY space_id",
      ),
    ).toEqual(
      [
        [NONE, GMAIL, C_ORG],
        [TEAM_BARE, OWN_INT, C_HOME],
        [THEIRS, GMAIL, C_ORG],
      ].map(([spaceId, integration, clientRef]) => ({
        space_id: spaceId,
        actor_type: "system",
        resource_id: `${integration}#primary`,
        before: null,
        after: { clientRef, level: "space", reason: "upgrade_former_space_tier" },
      })),
    );
    const resolved = await resolveSpaceDefaults(ORG, [GMAIL, OWN_INT], [NONE, TEAM_BARE, THEIRS]);
    expect(resolved(TEAM_BARE, OWN_INT, "primary")?.id).toBe(C_HOME);
    expect(resolved(NONE, GMAIL, "primary")?.id).toBe(C_ORG);
    expect(resolved(THEIRS, GMAIL, "primary")?.id).toBe(C_ORG);
    expect(await pending()).toBe(0);
  });

  it("a default the space may not hold a choice of is listed lost", async () => {
    // No offer brings GMAIL to a personal space: NONE and THEIRS may take no row of it.
    await db.execute(sql.raw(`DELETE FROM org_package_offers WHERE package_id = '${GMAIL}'`));
    const dry = await run(false);
    expect(dry.defaults).toEqual({
      preserved: [kept(TEAM_BARE, OWN_INT, C_HOME)],
      lost: [kept(NONE, GMAIL, C_ORG), kept(THEIRS, GMAIL, C_ORG)],
    });
    expect(lines).toContain(
      `  default lost: space ${NONE}, integration ${GMAIL}, auth primary (client ${C_ORG} before): the space holds no row of it and may not take one`,
    );
  });

  it("a second --apply writes nothing", async () => {
    await run(true);
    const again = await run(true);
    expect(again).toEqual({
      placements: [],
      shares: [],
      offered: [],
      deleted: [],
      flagged: [],
      clients: [],
      defaults: { preserved: [], lost: [] },
    });
    expect(await pending()).toBe(0);
  });
});
