// SPDX-License-Identifier: Apache-2.0

/**
 * Script `0065`: implicit OAuth client defaults become explicit. It runs on the schema it ran
 * against, the journal through `0126` (the last migration before the release that retired the
 * offer `mode`, which this script still reads): a process on a `PGLITE_DATA_DIR`, as an operator
 * runs it, since the test database holds the current schema.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/pglite";
import { PENDING } from "../migration/0065-explicit-oauth-client-defaults.ts";
import {
  assertNoPendingDataScripts,
  PENDING_DATA_SCRIPTS,
} from "../../apps/api/src/lib/boot-guards/pending-data-scripts.ts";
import {
  copyDataDir,
  floorDataDir,
  inspectDataDir,
  rows,
  runMigrationScript,
  useTempDirs,
} from "./helpers/floor-database.ts";

const SCRIPT = new URL("../migration/0065-explicit-oauth-client-defaults.ts", import.meta.url)
  .pathname;
const FLOOR = "0126_integration_clients_and_model_connections";
const ENTRY = PENDING_DATA_SCRIPTS.find((e) => e.after === "0125")!;

const ORG = "e0000000-0000-4000-8000-000000000065";
const USER = "usr_0065_owner";
const STRANGER = "usr_0065_stranger";
const A = "spc_0065_a";
const B = "spc_0065_b";
const C = "spc_0065_c";
const INTEGRATION = "@mig0065/service";
const SYSTEM = "@mig0065/system";

// Homed in A (placed there without a row), shared into B (a row), placed nowhere in C.
const BASE = `
  INSERT INTO "user" (id, name, email) VALUES
    ('${USER}', 'Owner', 'owner-0065@test.com'), ('${STRANGER}', 'Stranger', 'stranger-0065@test.com');
  INSERT INTO organizations (id, name, slug) VALUES ('${ORG}', 'Mig 0065', 'mig0065');
  INSERT INTO org_members (org_id, user_id, role) VALUES ('${ORG}', '${USER}', 'owner');
  INSERT INTO spaces (id, org_id, name, is_default) VALUES
    ('${A}', '${ORG}', 'A', true), ('${B}', '${ORG}', 'B', false), ('${C}', '${ORG}', 'C', false);
  INSERT INTO packages (id, org_id, type, source, home_space_id)
    VALUES ('${INTEGRATION}', '${ORG}', 'integration', 'local', '${A}');
  INSERT INTO packages (id, type, source) VALUES ('${SYSTEM}', 'integration', 'system');
  INSERT INTO space_packages (space_id, package_id, enabled) VALUES ('${B}', '${INTEGRATION}', true);
`;

let clock = 0;
let counter = 0;
const id = () => `00000000-0000-4000-8000-${String(65_000 + counter++).padStart(12, "0")}`;

/** The SQL for one client row, creation order being the old fallback's order. */
function client(opts: {
  spaceId: string | null;
  authKey: string;
  isDefault?: boolean;
  auto?: boolean;
  integrationId?: string;
}): { id: string; sql: string } {
  const clientRowId = id();
  const space = opts.spaceId === null ? "NULL" : `'${opts.spaceId}'`;
  const sql = `INSERT INTO integration_oauth_clients
    (id, org_id, space_id, integration_package_id, auth_key, client_id, client_secret_encrypted,
     token_endpoint_auth_method, auto_provisioned, issuer, is_default, created_at)
    VALUES ('${clientRowId}', '${ORG}', ${space}, '${opts.integrationId ?? INTEGRATION}',
      '${opts.authKey}', 'c-${clock}', '${opts.auto ? "" : "x"}',
      ${opts.auto ? "'none'" : "NULL"}, ${opts.auto === true},
      ${opts.auto ? "'https://as.example.com'" : "NULL"}, ${opts.isDefault === true},
      '${new Date(Date.UTC(2026, 0, 1, 0, 0, clock++)).toISOString()}');`;
  return { id: clientRowId, sql };
}

const personalSpace = (spaceId: string, owner: string) =>
  `INSERT INTO spaces (id, org_id, name, owner_user_id, visibility)
     VALUES ('${spaceId}', '${ORG}', '${spaceId}', '${owner}', 'private');`;
const offer = (mode: "available" | "on_by_default") =>
  `INSERT INTO org_package_offers (org_id, package_id, mode) VALUES ('${ORG}', '${INTEGRATION}', '${mode}');`;

const tempDir = useTempDirs();
const ids: Record<string, string> = {};
// The schema and fixture are replayed once; each test works on its own copy of this directory,
// which `useTempDirs` (cleaned after every test) must not own.
const base = mkdtempSync(join(tmpdir(), "pglite-0065-base-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

beforeAll(async () => {
  clock = 0;
  const seeds: string[] = [];
  const seed = (opts: Parameters<typeof client>[0]) => {
    const c = client(opts);
    seeds.push(c.sql);
    return c.id;
  };
  // a: a flagged space row (not the oldest) beside an org flag → choice = the flagged row.
  ids.flaggedOld = seed({ spaceId: A, authKey: "flagged" });
  ids.flagged = seed({ spaceId: A, authKey: "flagged", isDefault: true });
  seed({ spaceId: null, authKey: "flagged", isDefault: true });
  // b: no flag anywhere → the oldest own manual client.
  ids.fallbackOldest = seed({ spaceId: A, authKey: "fallback" });
  seed({ spaceId: A, authKey: "fallback" });
  seed({ spaceId: A, authKey: "fallback", auto: true });
  // b skipped: the org flags a client for the auth, the space inherits.
  seed({ spaceId: A, authKey: "orgflag" });
  ids.orgFlagged = seed({ spaceId: null, authKey: "orgflag", isDefault: true });
  // c: an org tier with manual clients and none flagged → its oldest manual one (the auto one is skipped).
  seed({ spaceId: null, authKey: "orgfallback", auto: true });
  ids.orgOldest = seed({ spaceId: null, authKey: "orgfallback" });
  seed({ spaceId: null, authKey: "orgfallback" });
  // Another space, own manual client, org tier with no clients at all.
  ids.otherSpace = seed({ spaceId: B, authKey: "solo" });
  // A space the integration is not placed in: its choice cannot be written.
  ids.unplaced = seed({ spaceId: C, authKey: "solo", isDefault: true });
  await floorDataDir({
    through: FLOOR,
    fixture: BASE + seeds.join("\n"),
    dir: base,
  });
}, 60_000);

const fresh = () => copyDataDir(base, `${tempDir("pglite-0065-")}/data`);
const exec = (dir: string, sql: string) => inspectDataDir(dir, (pg) => pg.exec(sql));
const run = (dir: string, apply: boolean) =>
  runMigrationScript(SCRIPT, dir, { apply, cwd: tempDir("cwd-0065-") });

const pending = (dir: string) =>
  inspectDataDir(dir, async (pg) => {
    const err = await assertNoPendingDataScripts(null, [ENTRY], drizzle(pg)).then(
      () => null,
      (e: Error) => e,
    );
    return err === null ? 0 : Number(/: (\d+) pending/.exec(err.message)![1]);
  });
/** The script's own copy of the guard's predicate, which must read what the guard reads. */
const scriptPending = (dir: string) =>
  inspectDataDir(
    dir,
    async (pg) =>
      ((await drizzle(pg).execute(PENDING)).rows[0] as { pending: number } | undefined)?.pending ??
      0,
  );
const choices = (dir: string) =>
  inspectDataDir(dir, async (pg) => {
    const found = await rows<{ space_id: string; auth_key: string; client_id: string }>(
      pg,
      `SELECT sp.space_id, d.key AS auth_key, d.value AS client_id
         FROM space_packages sp, jsonb_each_text(sp.oauth_client_defaults) d`,
    );
    return new Map(found.map((r) => [`${r.space_id}|${r.auth_key}`, r.client_id]));
  });
const placementOf = (dir: string, spaceId: string, packageId = INTEGRATION) =>
  inspectDataDir(dir, async (pg) => {
    const [row] = await rows<{
      enabled: boolean;
      placed_by_offer: boolean;
      oauth_client_defaults: Record<string, string>;
    }>(
      pg,
      `SELECT enabled, placed_by_offer, oauth_client_defaults FROM space_packages
         WHERE space_id = '${spaceId}' AND package_id = '${packageId}'`,
    );
    return row;
  });
const isDefault = (dir: string, clientId: string) =>
  inspectDataDir(
    dir,
    async (pg) =>
      (
        await rows<{ is_default: boolean }>(
          pg,
          `SELECT is_default FROM integration_oauth_clients WHERE id = '${clientId}'`,
        )
      )[0]!.is_default,
  );

describe("0065 — OAuth client defaults become explicit", () => {
  it("a dry run writes nothing", async () => {
    const dir = fresh();
    const before = await pending(dir);
    expect(before).toBeGreaterThan(0);
    const lines = run(dir, false);
    expect(lines.at(-1)).toContain("DRY RUN");
    expect(lines).toContain("space choices from flags: 1");
    expect((await choices(dir)).size).toBe(0);
    expect(await isDefault(dir, ids.flagged!)).toBe(true);
    expect(await placementOf(dir, A)).toBeUndefined();
    expect(await pending(dir)).toBe(before);
  }, 60_000);

  it("--apply preserves the effective defaults the old rules gave", async () => {
    const dir = fresh();
    const lines = run(dir, true);
    expect(lines.at(-1)).toBe("0065: APPLIED — committed.");
    const chosen = await choices(dir);
    // a: the flagged row, not the oldest.
    expect(chosen.get(`${A}|flagged`)).toBe(ids.flagged!);
    // b: the oldest manual client, never the auto-provisioned one; none where the org flags one.
    expect(chosen.get(`${A}|fallback`)).toBe(ids.fallbackOldest!);
    expect(chosen.has(`${A}|orgflag`)).toBe(false);
    // b also reaches a space whose org has no client.
    expect(chosen.get(`${B}|solo`)).toBe(ids.otherSpace!);
    // c: the oldest manual org client is flagged; a flagged one stays.
    expect(await isDefault(dir, ids.orgOldest!)).toBe(true);
    expect(await isDefault(dir, ids.orgFlagged!)).toBe(true);
    // A placed without a row: the row is created with the default `enabled` (off), never activated.
    expect(await placementOf(dir, A)).toMatchObject({ enabled: false, placed_by_offer: false });
    // B's existing row keeps its state.
    expect((await placementOf(dir, B))!.enabled).toBe(true);
    // C: no placement, no choice, reported.
    expect(await placementOf(dir, C)).toBeUndefined();
    expect(lines).toContain(
      `  ${C}: ${INTEGRATION} solo → flagged client ${ids.unplaced!} NOT written: the integration is not placed in this space`,
    );
    expect(lines).toContain("placement rows created to hold a choice: 1");
    expect(lines).toContain("space choices not written (integration not placed): 1");
    // d: no space row is flagged any more.
    expect(
      await inspectDataDir(dir, (pg) =>
        rows(
          pg,
          "SELECT 1 FROM integration_oauth_clients WHERE space_id IS NOT NULL AND is_default",
        ),
      ),
    ).toEqual([]);
    expect(await pending(dir)).toBe(0);
  }, 60_000);

  it("a second --apply writes nothing", async () => {
    const dir = fresh();
    run(dir, true);
    const again = run(dir, true);
    expect(again.at(-1)).toContain("nothing pending");
    expect(await pending(dir)).toBe(0);
  }, 60_000);

  it("the script's predicate reads what the guard reads", async () => {
    const dir = fresh();
    expect(await scriptPending(dir)).toBe(await pending(dir));
    run(dir, true);
    expect(await scriptPending(dir)).toBe(await pending(dir));
    await exec(
      dir,
      [
        client({ spaceId: B, authKey: "again", isDefault: true }).sql,
        client({ spaceId: null, authKey: "again2" }).sql,
      ].join("\n"),
    );
    expect(await scriptPending(dir)).toBe(2);
    expect(await pending(dir)).toBe(2);
  }, 60_000);

  it("a re-run after the release writes nothing: a space that chose to inherit stays so", async () => {
    const dir = fresh();
    await exec(dir, "DELETE FROM integration_oauth_clients;");
    // After the release some space has chosen (the first space client writes one).
    const chosen = client({ spaceId: B, authKey: "solo" });
    await exec(
      dir,
      `${chosen.sql}
       UPDATE space_packages SET oauth_client_defaults = '{"solo": "${chosen.id}"}'::jsonb
         WHERE space_id = '${B}' AND package_id = '${INTEGRATION}';
       ${client({ spaceId: A, authKey: "bonly" }).sql}`,
    );
    expect(await pending(dir)).toBe(0);
    const lines = run(dir, true);
    expect((await choices(dir)).has(`${A}|bonly`)).toBe(false);
    expect(lines.at(-1)).toContain("nothing pending");
  }, 60_000);

  it("a database whose only implicit defaults are step b's is still made explicit", async () => {
    const dir = fresh();
    // Every org tier flagged, no flagged space row, no choice anywhere: the guard reads 0.
    const oldest = client({ spaceId: B, authKey: "solo2" });
    await exec(
      dir,
      `DELETE FROM integration_oauth_clients;
       ${client({ spaceId: null, authKey: "flagged", isDefault: true }).sql}
       ${oldest.sql}
       ${client({ spaceId: B, authKey: "solo2" }).sql}`,
    );
    expect(await pending(dir)).toBe(0);
    const lines = run(dir, true);
    expect(lines.at(-1)).toBe("0065: APPLIED — committed.");
    expect(lines).toContain("space choices from the oldest-client fallback: 1");
    expect((await choices(dir)).get(`${B}|solo2`)).toBe(oldest.id);
  }, 60_000);

  it("does not override a space that already has a choice while other rows are pending", async () => {
    const dir = fresh();
    const second = client({ spaceId: A, authKey: "chosen" });
    await exec(
      dir,
      `${client({ spaceId: A, authKey: "chosen" }).sql}
       ${second.sql}
       INSERT INTO space_packages (space_id, package_id, enabled, oauth_client_defaults)
         VALUES ('${A}', '${INTEGRATION}', false, '{"chosen": "${second.id}"}'::jsonb);`,
    );
    run(dir, true);
    expect((await choices(dir)).get(`${A}|chosen`)).toBe(second.id);
  }, 60_000);

  it("an `on_by_default` offer places it without a row: the created row is on and offer-only", async () => {
    const dir = fresh();
    await exec(dir, offer("on_by_default"));
    run(dir, true);
    expect(await placementOf(dir, C)).toMatchObject({ enabled: true, placed_by_offer: true });
    expect((await choices(dir)).get(`${C}|solo`)).toBe(ids.unplaced!);
  }, 60_000);

  it("an `available` offer places it without a row: the created row is off and offer-only", async () => {
    const dir = fresh();
    await exec(dir, offer("available"));
    run(dir, true);
    expect(await placementOf(dir, C)).toMatchObject({ enabled: false, placed_by_offer: true });
    expect((await choices(dir)).get(`${C}|solo`)).toBe(ids.unplaced!);
  }, 60_000);

  it("two auths of one integration in one space land on a single created row", async () => {
    const dir = fresh();
    const second = client({ spaceId: C, authKey: "second", isDefault: true });
    await exec(dir, `${offer("available")}\n${second.sql}`);
    const lines = run(dir, true);
    // A (home) and C (offer): one row each.
    expect(lines).toContain("placement rows created to hold a choice: 2");
    expect((await placementOf(dir, C))!.oauth_client_defaults).toEqual({
      solo: ids.unplaced!,
      second: second.id,
    });
  }, 60_000);

  it("a personal space takes a choice only where an offer places the integration", async () => {
    const dir = fresh();
    const personal = "spc_0065_stranger";
    const owned = client({ spaceId: personal, authKey: "solo", isDefault: true });
    await exec(dir, `${personalSpace(personal, STRANGER)}\n${owned.sql}`);
    const before = run(dir, false);
    expect(before.some((l) => l.startsWith(`  ${personal}:`) && l.includes("NOT written"))).toBe(
      true,
    );
    await exec(dir, offer("available"));
    run(dir, true);
    expect(await placementOf(dir, personal)).toMatchObject({
      enabled: false,
      placed_by_offer: true,
      oauth_client_defaults: { solo: owned.id },
    });
  }, 60_000);

  it("a system integration is placed without a row: the row is created off, not offered", async () => {
    const dir = fresh();
    const system = client({ spaceId: C, authKey: "solo", isDefault: true, integrationId: SYSTEM });
    await exec(dir, system.sql);
    run(dir, true);
    expect(await placementOf(dir, C, SYSTEM)).toMatchObject({
      enabled: false,
      placed_by_offer: false,
      oauth_client_defaults: { solo: system.id },
    });
  }, 60_000);
});
