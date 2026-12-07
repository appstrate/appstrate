// SPDX-License-Identifier: Apache-2.0

/**
 * Script `0041` on a database at drizzle `0125` (beta.74's last entry, the schema it ran against): a
 * user-owned connection of a system or org client, or of none, becomes org-scoped with its origin
 * space and shares kept; an end user's row and a space client's row (a space-tier auto client's
 * included) stay in their space; a label the owner already holds at org scope is renamed; every
 * resolution layer (pins, defaults) keeps naming the same connection, which still reaches its
 * origin space, the fallback of an owner who connected in two spaces aside: both rows reach each
 * space, and it asks.
 */

import { describe, expect, it } from "bun:test";
import {
  floorDataDir,
  inspectDataDir,
  rows,
  runMigrationScript,
  useTempDirs,
} from "./helpers/floor-database.ts";

const SCRIPT = new URL("../migration/0041-widen-connections-to-org-scope.ts", import.meta.url)
  .pathname;

const ORG = "e0000000-0000-4000-8000-000000000041";
const OTHER_ORG = "e0000000-0000-4000-8000-000000000141";
const OWNER = "usr_0041_owner";
const MEMBER = "usr_0041_member";
const OTHER_OWNER = "usr_0041_other";
const HOME = "spc_0041_home";
const SECOND = "spc_0041_second";
const OTHER_HOME = "spc_0041_other_home";
const INTEGRATION = "@mig0041/svc";
const AGENT = "@mig0041/agent";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const BASE = `
  INSERT INTO "user" (id, name, email) VALUES
    ('${OWNER}', 'Owner', 'o-0041@test.com'), ('${MEMBER}', 'Member', 'm-0041@test.com'),
    ('${OTHER_OWNER}', 'Other', 'x-0041@test.com');
  INSERT INTO organizations (id, name, slug) VALUES
    ('${ORG}', 'Mig 0041', 'mig0041'), ('${OTHER_ORG}', 'Mig 0041 other', 'mig0041-other');
  INSERT INTO org_members (org_id, user_id, role) VALUES
    ('${ORG}', '${OWNER}', 'owner'), ('${ORG}', '${MEMBER}', 'member'),
    ('${OTHER_ORG}', '${OTHER_OWNER}', 'owner');
  INSERT INTO spaces (id, org_id, name, is_default) VALUES
    ('${HOME}', '${ORG}', 'Home', true), ('${SECOND}', '${ORG}', 'Second', false),
    ('${OTHER_HOME}', '${OTHER_ORG}', 'Home', true);
  INSERT INTO packages (id, org_id, type, source, home_space_id) VALUES
    ('${INTEGRATION}', '${ORG}', 'integration', 'local', '${HOME}'),
    ('${AGENT}', '${ORG}', 'agent', 'local', '${HOME}');
`;

interface ConnectionSpec {
  n: number;
  space: string;
  org?: string;
  user?: string;
  endUser?: string;
  client?: string | null;
  label?: string;
  shared?: boolean;
}

/** One space-scoped connection (what drizzle `0086` left), its share if any. */
const connection = (c: ConnectionSpec) => `
  INSERT INTO integration_connections
    (id, integration_package_id, auth_key, account_id, org_id, space_id, user_id, end_user_id,
     credentials_encrypted, client_ref, label)
  VALUES ('${uuid(c.n)}', '${INTEGRATION}', 'primary', 'acct-${c.n}', '${c.org ?? ORG}', '${c.space}',
    ${c.endUser ? "NULL" : `'${c.user ?? OWNER}'`}, ${c.endUser ? `'${c.endUser}'` : "NULL"}, 'x',
    ${c.client ? `'${c.client}'` : "NULL"}, '${c.label ?? `Connexion ${c.n}`}');
  ${
    c.shared
      ? `INSERT INTO integration_connection_shares (connection_id, space_id, org_id)
           VALUES ('${uuid(c.n)}', '${c.space}', '${c.org ?? ORG}');`
      : ""
  }`;

/** A client of the integration; `space` set is a space-tier one. */
const client = (n: number, space: string | null, auto = false) => `
  INSERT INTO integration_oauth_clients
    (id, org_id, space_id, integration_package_id, auth_key, client_id, client_secret_encrypted,
     token_endpoint_auth_method, auto_provisioned, issuer)
  VALUES ('${uuid(n)}', '${ORG}', ${space ? `'${space}'` : "NULL"}, '${INTEGRATION}', 'primary',
    'cid-${n}', '${auto ? "" : "x"}', ${auto ? "'none'" : "NULL"}, ${auto},
    ${auto ? "'https://as.example.com'" : "NULL"});`;

const endUser = (id: string, space: string) =>
  `INSERT INTO end_users (id, org_id, space_id) VALUES ('${id}', '${ORG}', '${space}');`;

const tempDir = useTempDirs();
const database = (fixture: string) =>
  floorDataDir({
    through: "0125_space_package_oauth_client_defaults",
    fixture: BASE + fixture,
    dir: tempDir("pglite-0041-"),
  });
const run = (dataDir: string, apply: boolean) =>
  runMigrationScript(SCRIPT, dataDir, { apply, cwd: tempDir("cwd-0041-") });
const query = (dataDir: string, sql: string) =>
  inspectDataDir(dataDir, (pg) => rows<Record<string, unknown>>(pg, sql));

/** A connection's scope: its space, origin space and the spaces it is shared into. */
const scopeOf = async (dataDir: string, n: number) => {
  const [row] = await query(
    dataDir,
    `SELECT space_id, origin_space_id,
       COALESCE((SELECT array_agg(s.space_id ORDER BY s.space_id)
                 FROM integration_connection_shares s WHERE s.connection_id = c.id), '{}') AS shared
     FROM integration_connections c WHERE id = '${uuid(n)}'`,
  );
  return { spaceId: row!.space_id, originSpaceId: row!.origin_space_id, shared: row!.shared };
};
const labels = async (dataDir: string, ids: number[]) =>
  Object.fromEntries(
    (
      await query(
        dataDir,
        `SELECT id, label FROM integration_connections
         WHERE id IN (${ids.map((n) => `'${uuid(n)}'`).join(", ")})`,
      )
    ).map((r) => [r.id, r.label]),
  );
const wholeRows = (dataDir: string, ids: number[]) =>
  query(
    dataDir,
    `SELECT * FROM integration_connections
     WHERE id IN (${ids.map((n) => `'${uuid(n)}'`).join(", ")}) ORDER BY id`,
  );
/** Whether the row serves `space`: its org's, scoped to it or to the org (`connectionInSpace`). */
const reaches = async (dataDir: string, n: number, space: string) =>
  (
    await query(
      dataDir,
      `SELECT count(*)::int AS n FROM integration_connections c
       WHERE c.id = '${uuid(n)}'
         AND c.org_id = (SELECT org_id FROM spaces WHERE id = '${space}')
         AND (c.space_id = '${space}' OR c.space_id IS NULL)`,
    )
  )[0]!.n === 1;

describe("0041 — connections widened to org scope", () => {
  it("widens system, org and client-less rows with origin and shares; leaves end-user and space-client rows", async () => {
    const dataDir = await database(`
      ${endUser("eu_0041", HOME)}
      ${client(901, null)} ${client(902, HOME)} ${client(903, HOME, true)}
      ${connection({ n: 1, space: HOME, client: "system-svc", shared: true })}
      ${connection({ n: 2, space: HOME, client: uuid(901) })}
      ${connection({ n: 3, space: HOME })}
      ${connection({ n: 4, space: HOME, endUser: "eu_0041" })}
      ${connection({ n: 5, space: HOME, client: uuid(902) })}
      ${connection({ n: 6, space: HOME, client: uuid(903) })}
    `);
    const untouched = [4, 5, 6];
    const before = await wholeRows(dataDir, untouched);

    let lines = run(dataDir, false);
    expect(lines[0]).toBe("0041 — DRY RUN");
    expect(lines[1]).toStartWith("database: ");
    expect(lines).toContain("to widen: 3");
    expect(lines.at(-1)).toContain("DRY RUN");
    expect(await scopeOf(dataDir, 1)).toEqual({
      spaceId: HOME,
      originSpaceId: null,
      shared: [HOME],
    });

    lines = run(dataDir, true);
    expect(lines.at(-1)).toBe("0041: APPLIED — committed.");
    expect(await scopeOf(dataDir, 1)).toEqual({
      spaceId: null,
      originSpaceId: HOME,
      shared: [HOME],
    });
    for (const n of [2, 3]) {
      expect(await scopeOf(dataDir, n)).toEqual({ spaceId: null, originSpaceId: HOME, shared: [] });
    }
    expect(await wholeRows(dataDir, untouched)).toEqual(before);

    lines = run(dataDir, true);
    expect(lines).toContain("to widen: 0");
    expect(lines).toContain("left to widen: 0");
  }, 60_000);

  it("renames a label its owner holds twice once both rows are org-scoped, and only then", async () => {
    const dataDir = await database(`
      ${connection({ n: 1, space: HOME, label: "Work" })}
      ${connection({ n: 2, space: SECOND, label: "Work" })}
      ${connection({ n: 3, space: HOME, user: MEMBER, label: "Work" })}
    `);
    const lines = run(dataDir, true);
    const relabeled = lines.filter((line) => line.startsWith("  relabel "));
    expect(relabeled).toHaveLength(1);
    expect(relabeled[0]).toEndWith(`: "Work" → "Work (2)"`);
    expect(lines).toContain(`org ${ORG}: widened 3, relabeled 1`);
    const labelOf = await labels(dataDir, [1, 2, 3]);
    expect([labelOf[uuid(1)], labelOf[uuid(2)]].sort()).toEqual(["Work", "Work (2)"]);
    expect(labelOf[uuid(3)]).toBe("Work");
  }, 60_000);

  it("an admin pin in the origin space names the same connection, which still reaches it, after the widening", async () => {
    const dataDir = await database(`
      ${connection({ n: 1, space: HOME, user: MEMBER, shared: true })}
      INSERT INTO integration_pins (space_id, package_id, integration_package_id, user_id, connection_ids)
        VALUES ('${HOME}', '${AGENT}', '${INTEGRATION}', NULL, ARRAY['${uuid(1)}']::uuid[]);
    `);
    const pins = () =>
      query(dataDir, "SELECT space_id, package_id, user_id, connection_ids FROM integration_pins");
    const before = await pins();
    expect(await reaches(dataDir, 1, HOME)).toBe(true);
    run(dataDir, true);
    expect((await scopeOf(dataDir, 1)).spaceId).toBeNull();
    expect(await pins()).toEqual(before);
    expect(await reaches(dataDir, 1, HOME)).toBe(true);
  }, 60_000);

  describe("each resolution layer names the same connection, reaching its origin space, after the widening", () => {
    it("a member pin", async () => {
      const dataDir = await database(`
        ${connection({ n: 1, space: HOME, user: MEMBER })}
        ${connection({ n: 2, space: HOME, user: MEMBER })}
        INSERT INTO integration_pins (space_id, package_id, integration_package_id, user_id, connection_ids)
          VALUES ('${HOME}', '${AGENT}', '${INTEGRATION}', '${MEMBER}', ARRAY['${uuid(1)}']::uuid[]);
      `);
      run(dataDir, true);
      expect(
        (await query(dataDir, "SELECT connection_ids FROM integration_pins"))[0]!.connection_ids,
      ).toEqual([uuid(1)]);
      for (const n of [1, 2]) expect(await reaches(dataDir, n, HOME)).toBe(true);
    }, 60_000);

    for (const enforce of [false, true]) {
      it(`a space default (${enforce ? "enforced" : "soft"})`, async () => {
        const dataDir = await database(`
          ${connection({ n: 1, space: HOME, user: MEMBER, shared: true })}
          INSERT INTO integration_org_defaults (space_id, integration_package_id, connection_ids, enforce)
            VALUES ('${HOME}', '${INTEGRATION}', ARRAY['${uuid(1)}']::uuid[], ${enforce});
        `);
        run(dataDir, true);
        const [def] = await query(
          dataDir,
          "SELECT connection_ids, enforce FROM integration_org_defaults",
        );
        expect(def).toEqual({ connection_ids: [uuid(1)], enforce });
        expect(await scopeOf(dataDir, 1)).toEqual({
          spaceId: null,
          originSpaceId: HOME,
          shared: [HOME],
        });
        expect(await reaches(dataDir, 1, HOME)).toBe(true);
      }, 60_000);
    }

    it("a schedule override", async () => {
      const dataDir = await database(`
        ${connection({ n: 1, space: HOME, user: MEMBER })}
        ${connection({ n: 2, space: HOME, user: MEMBER })}
        INSERT INTO package_schedules (id, package_id, user_id, org_id, space_id, cron_expression, enabled, connection_overrides)
          VALUES ('sch_0041', '${AGENT}', '${MEMBER}', '${ORG}', '${HOME}', '0 * * * *', true,
            '{"${INTEGRATION}": ["${uuid(2)}"]}'::jsonb);
      `);
      run(dataDir, true);
      expect(
        (await query(dataDir, "SELECT connection_overrides FROM package_schedules"))[0]!
          .connection_overrides,
      ).toEqual({ [INTEGRATION]: [uuid(2)] });
      for (const n of [1, 2]) expect(await reaches(dataDir, n, HOME)).toBe(true);
    }, 60_000);

    it("the fallback, for an owner's one connection", async () => {
      const dataDir = await database(connection({ n: 1, space: HOME }));
      const owned = (space: string) =>
        query(
          dataDir,
          `SELECT id FROM integration_connections c
           WHERE c.user_id = '${OWNER}' AND c.org_id = '${ORG}'
             AND (c.space_id = '${space}' OR c.space_id IS NULL)`,
        );
      expect(await owned(HOME)).toEqual([{ id: uuid(1) }]);
      run(dataDir, true);
      expect(await owned(HOME)).toEqual([{ id: uuid(1) }]);
    }, 60_000);

    it("an owner who connected from two spaces: both rows reach each space, and the run asks", async () => {
      const dataDir = await database(`
        ${connection({ n: 1, space: HOME, label: "One" })}
        ${connection({ n: 2, space: SECOND, label: "Two" })}
      `);
      run(dataDir, true);
      for (const n of [1, 2]) {
        for (const space of [HOME, SECOND]) expect(await reaches(dataDir, n, space)).toBe(true);
      }
    }, 60_000);
  });

  it("widens each organization in a transaction of its own, each rolled back on a dry run", async () => {
    const dataDir = await database(`
      ${connection({ n: 1, space: HOME })}
      ${connection({ n: 2, space: OTHER_HOME, org: OTHER_ORG, user: OTHER_OWNER })}
    `);
    const lines = run(dataDir, false);
    for (const org of [ORG, OTHER_ORG]) {
      expect(lines).toContain(`org ${org}: widened 1, relabeled 0`);
    }
    expect((await scopeOf(dataDir, 1)).spaceId).toBe(HOME);
    expect((await scopeOf(dataDir, 2)).spaceId).toBe(OTHER_HOME);

    const applied = run(dataDir, true);
    expect(applied.filter((line) => line.startsWith("org "))).toHaveLength(2);
    expect((await scopeOf(dataDir, 1)).spaceId).toBeNull();
    expect((await scopeOf(dataDir, 2)).spaceId).toBeNull();
    expect(applied).toContain("left to widen: 0");
  }, 60_000);
});
