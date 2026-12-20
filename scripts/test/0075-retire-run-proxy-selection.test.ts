// SPDX-License-Identifier: Apache-2.0

/**
 * Script `0075` on a database the boot migrator built to the release's head, which still holds the
 * proxy selection (the release drops nothing; the follow-up release does): the boot refuses while
 * anything of `RETIRED_RUN_PROXY_SELECTION` is stored, naming the script; the dry run lists every
 * selection, grant and audit url without a URL or a credential and writes nothing; `--apply`
 * clears exactly those, leaves every other setting, input, schedule, scope, audit event and run as
 * it was, and lifts the refusal; a second `--apply` matches nothing. The unattended data-scripts
 * step (`applyPendingDataScripts`) runs it to the same end.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SQL } from "bun";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { applyCoreMigrations } from "@appstrate/db/core-migrations";
import { orgProxies } from "@appstrate/db/schema";
import { journalPGlite } from "../../apps/api/test/helpers/journal.ts";
import { describeRequiresPostgres } from "../../apps/api/test/helpers/tier.ts";
import {
  applyPendingDataScripts,
  assertNoPendingDataScripts,
  PENDING_DATA_SCRIPTS,
  RETIRED_RUN_PROXY_SELECTION,
  retiredProxyWhere,
  type PendingDatabase,
} from "../../apps/api/src/lib/boot-guards/pending-data-scripts.ts";
import {
  readProxyUrl,
  readSystemProxies,
  routeAfterUpgrade,
} from "../migration/0075-retire-run-proxy-selection.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const SCRIPT_PATH = "scripts/migration/0075-retire-run-proxy-selection.ts";
const SCRIPT = resolve(REPO_ROOT, SCRIPT_PATH);
const ENTRY = PENDING_DATA_SCRIPTS.find((e) => e.script === SCRIPT_PATH)!;
/** What the follow-up release drops, as `information_schema` lists it: all still there. */
const RETIRED_SCHEMA = `SELECT table_name || '.' || column_name AS c FROM information_schema.columns
  WHERE table_schema = 'public' AND (table_name = 'org_proxies'
    OR (table_name, column_name) IN (('organizations', 'default_proxy_id'),
      ('org_package_settings', 'proxy_id'), ('space_packages', 'proxy_id'),
      ('package_schedules', 'proxy_id_override'), ('runs', 'proxy_label')))
  ORDER BY 1`;
const RETIRED_SCHEMA_COLUMNS = [
  "org_package_settings.proxy_id",
  "org_proxies.created_at",
  "org_proxies.created_by",
  "org_proxies.enabled",
  "org_proxies.id",
  "org_proxies.label",
  "org_proxies.org_id",
  "org_proxies.source",
  "org_proxies.updated_at",
  "org_proxies.url_encrypted",
  "organizations.default_proxy_id",
  "package_schedules.proxy_id_override",
  "runs.proxy_label",
  "space_packages.proxy_id",
].map((c) => ({ c }));
/** `FIXTURE`'s rows the `0075` entry counts. */
const PENDING = 24;

const USER = "usr_0075_owner";
const ORG_A = "e0000000-0000-4000-8000-000000000075";
const ORG_B = "e0000000-0000-4000-8000-000000000173";
const A_HOME = "spc_0075_a_home";
const A_TEAM = "spc_0075_a_team";
const A_MINE = "spc_0075_a_mine";
const B_HOME = "spc_0075_b_home";
const AGENT = "@mig0075/agent";
const OTHER = "@mig0075/other";
const B_AGENT = "@mig0075/b-agent";
const PARIS = "e0000000-0000-4000-8000-0000000000a1"; // custom, enabled
const OLD = "e0000000-0000-4000-8000-0000000000b2"; // custom, disabled
const BERLIN = "e0000000-0000-4000-8000-0000000000b3"; // custom of org B
const SECRETS = [
  "fakeuser",
  "fakepass",
  "proxy.example",
  "sysuser",
  "syspass",
  "sys.example",
  "custuser",
  "custpass",
  "cust.example",
];
const ENV = {
  PROXY_URL: "http://fakeuser:fakepass@proxy.example:8080",
  SYSTEM_PROXIES: JSON.stringify([
    {
      id: "fr-res",
      label: "Residential FR",
      url: "http://sysuser:syspass@sys.example:3128",
      isDefault: true,
    },
    { id: "us-dc", label: "US DC", url: "http://sysuser:syspass@sys.example:3129", enabled: false },
  ]),
};
const SETTINGS = '{"values": {"tone": "dry"}, "locked": ["tone"]}';
const json = (value: unknown) => `'${JSON.stringify(value)}'`;
/** What the proxy routes recorded, a `url` in `after`; the rest of the log is no proxy's. */
const AUDIT: [id: string, action: string, after: unknown][] = [
  [
    "aud_created",
    "proxy.created",
    { label: "Paris", url: "http://custuser:custpass@cust.example:1" },
  ],
  [
    "aud_updated",
    "proxy.updated",
    { url: "http://custuser:custpass@cust.example:2", enabled: true },
  ],
  ["aud_toggled", "proxy.updated", { enabled: false }],
  ["aud_plain", "proxy.created", { label: "Plain", url: "http://cust.example:3" }],
  ["aud_deleted", "proxy.deleted", null],
  ["aud_model", "model.created", { url: "http://custuser:custpass@cust.example:4" }],
];
/** `AUDIT` once `--apply` has removed the `url`s: only those events differ. */
const AUDIT_RETIRED: Record<string, unknown> = {
  aud_created: { label: "Paris" },
  aud_updated: { enabled: true },
  aud_plain: { label: "Plain" },
};
/** Run history, `proxy_label` included: the script touches no run. */
const RUNS = `
  INSERT INTO runs (id, package_id, user_id, space_id, org_id, status, started_at, version_label,
      model_label, proxy_label) VALUES
    ('run_0075_paris', '${AGENT}', '${USER}', '${A_TEAM}', '${ORG_A}', 'success', now(), '1.0.0', 'Model T', 'Paris'),
    ('run_0075_plain', '${OTHER}', '${USER}', '${A_HOME}', '${ORG_A}', 'failed', now(), NULL, NULL, NULL);
`;

const FIXTURE = `
  INSERT INTO "user" (id, name, email) VALUES ('${USER}', 'Owner', 'o-0075@test.com');
  INSERT INTO organizations (id, name, slug, default_proxy_id) VALUES
    ('${ORG_A}', 'Mig 0075', 'mig0075', '${PARIS}'), ('${ORG_B}', 'Other 0075', 'other0075', 'gone-proxy');
  INSERT INTO spaces (id, org_id, name, is_default) VALUES ('${A_HOME}', '${ORG_A}', 'Home', true),
    ('${A_TEAM}', '${ORG_A}', 'Team', false), ('${B_HOME}', '${ORG_B}', 'Home', true);
  INSERT INTO spaces (id, org_id, name, owner_user_id, visibility) VALUES
    ('${A_MINE}', '${ORG_A}', 'Mine', '${USER}', 'private');
  INSERT INTO packages (id, org_id, type, home_space_id) VALUES
    ('${AGENT}', '${ORG_A}', 'agent', '${A_HOME}'), ('${OTHER}', '${ORG_A}', 'agent', '${A_HOME}'),
    ('${B_AGENT}', '${ORG_B}', 'agent', '${B_HOME}');
  INSERT INTO org_package_settings (org_id, package_id, model_id, run_size, input_values, proxy_id) VALUES
    ('${ORG_A}', '${AGENT}', 'model-a', 'm', '{"tone": "dry"}', 'fr-res'),
    ('${ORG_A}', '${OTHER}', 'model-b', NULL, '{}', NULL);
  INSERT INTO space_packages (space_id, package_id, enabled, model_id, run_size, input_settings, proxy_id) VALUES
    ('${A_TEAM}', '${AGENT}', true, 'model-t', 'l', '${SETTINGS}', '${PARIS}'),
    ('${A_HOME}', '${OTHER}', true, NULL, NULL, '${SETTINGS}', 'none'),
    ('${A_MINE}', '${AGENT}', false, 'model-m', NULL, '${SETTINGS}', '${OLD}'),
    ('${A_TEAM}', '${OTHER}', true, 'model-u', 's', '${SETTINGS}', NULL),
    ('${B_HOME}', '${B_AGENT}', true, NULL, NULL, '${SETTINGS}', 'gone-proxy');
  INSERT INTO package_schedules (id, package_id, user_id, org_id, space_id, name, enabled, disabled_reason,
      cron_expression, timezone, input, model_id_override, proxy_id_override) VALUES
    ('sch_0075_on', '${AGENT}', '${USER}', '${ORG_A}', '${A_TEAM}', 'Nightly', true, NULL,
      '0 3 * * *', 'Europe/Paris', '{"q": 1}', 'model-s', '${PARIS}'),
    ('sch_0075_off', '${OTHER}', '${USER}', '${ORG_A}', '${A_HOME}', 'Paused', false, NULL,
      '0 4 * * *', 'UTC', NULL, NULL, 'fr-res'),
    ('sch_0075_plain', '${OTHER}', '${USER}', '${ORG_A}', '${A_HOME}', 'Plain', true, NULL,
      '0 5 * * *', 'UTC', NULL, NULL, NULL);
  INSERT INTO api_keys (id, org_id, space_id, name, key_hash, key_prefix, scopes) VALUES
    ('key_0075_proxy', '${ORG_A}', '${A_HOME}', 'Ops', 'h1', 'apst_1', '{agents:read,proxies:read,runs:read}'),
    ('key_0075_plain', '${ORG_B}', '${B_HOME}', 'Plain', 'h2', 'apst_2', '{agents:read}');
  INSERT INTO space_roles (id, org_id, key, name, permissions) VALUES
    ('srl_0075', '${ORG_A}', 'ops', 'Ops', '{agents:read,proxies:write}');
  INSERT INTO oauth_clients (id, client_id, redirect_uris, scopes, client_credentials_scopes) VALUES
    ('occ_0075', 'cli-0075', '{http://127.0.0.1/cb}', '{openid,proxies:delete}', '{agents:read,proxies:read}');
  INSERT INTO oauth_consents (id, client_id, user_id, scopes) VALUES
    ('ocs_0075', 'cli-0075', '${USER}', '{openid,proxies:write}');
  INSERT INTO oauth_refresh_tokens (id, token, client_id, user_id, scopes) VALUES
    ('ort_0075', 'rt', 'cli-0075', '${USER}', '{openid,proxies:read,proxies:write}');
  INSERT INTO oauth_access_tokens (id, client_id, scopes) VALUES ('oat_0075', 'cli-0075', '{proxies:delete}');
  INSERT INTO cli_refresh_tokens (id, token_hash, user_id, client_id, family_id, scope, expires_at) VALUES
    ('crt_0075', 'th', '${USER}', 'cli-0075', 'fam', 'openid  proxies:read agents:read', now() + interval '1 day');
  INSERT INTO device_codes (id, device_code, user_code, expires_at, status, client_id, scope) VALUES
    ('dvc_0075', 'dc', 'UC-0075', now() + interval '1 day', 'pending', 'cli-0075', 'proxies:write openid');
  INSERT INTO audit_events (org_id, actor_type, actor_id, action, resource_type, resource_id, after) VALUES
    ${AUDIT.map(
      ([id, action, after]) =>
        `('${ORG_A}', 'user', '${USER}', '${action}', '${action.split(".")[0]}', '${id}', ${
          after === null ? "NULL" : json(after)
        })`,
    ).join(",\n    ")};
`;
/** The custom proxies, written through the release's declaration of the retired table. */
const CUSTOM_PROXIES = [
  {
    id: PARIS,
    orgId: ORG_A,
    label: "Paris",
    urlEncrypted: "http://custuser:custpass@cust.example:1",
  },
  {
    id: OLD,
    orgId: ORG_A,
    label: "Old",
    urlEncrypted: "http://custuser:custpass@cust.example:2",
    enabled: false,
  },
  {
    id: BERLIN,
    orgId: ORG_B,
    label: "Berlin",
    urlEncrypted: "http://custuser:custpass@cust.example:3",
  },
];

const SNAPSHOT = {
  organizations: "SELECT id::text, slug, default_proxy_id FROM organizations ORDER BY id",
  org_proxies: "SELECT id::text FROM org_proxies ORDER BY id",
  org_package_settings: `SELECT org_id::text, package_id, model_id, run_size, input_values,
    generation_config, block_user_connections, proxy_id FROM org_package_settings ORDER BY 1, 2`,
  space_packages: `SELECT space_id, package_id, enabled, model_id, run_size, input_settings,
    placed_by_offer, shared_by, proxy_id FROM space_packages ORDER BY 1, 2`,
  package_schedules: `SELECT id, enabled, disabled_reason, cron_expression, timezone, input,
    model_id_override, version_override, connection_overrides, proxy_id_override
    FROM package_schedules ORDER BY id`,
  api_keys: "SELECT id, scopes FROM api_keys ORDER BY id",
  space_roles: "SELECT id, permissions FROM space_roles ORDER BY id",
  oauth_clients: "SELECT id, scopes, client_credentials_scopes FROM oauth_clients ORDER BY id",
  oauth_consents: "SELECT id, scopes FROM oauth_consents ORDER BY id",
  oauth_refresh_tokens: "SELECT id, scopes FROM oauth_refresh_tokens ORDER BY id",
  oauth_access_tokens: "SELECT id, scopes FROM oauth_access_tokens ORDER BY id",
  cli_refresh_tokens: "SELECT id, scope FROM cli_refresh_tokens ORDER BY id",
  device_codes: "SELECT id, scope FROM device_codes ORDER BY id",
  audit_events: `SELECT resource_id, action, resource_type, before, after FROM audit_events
    WHERE resource_id LIKE 'aud\\_%' ORDER BY resource_id`,
  runs: "SELECT id, status, version_label, model_label, proxy_label FROM runs ORDER BY id",
};
type Snapshot = Record<keyof typeof SNAPSHOT, Record<string, unknown>[]>;
/** The fixture's state once the proxy selection is retired: only those fields differ. */
function retired(before: Snapshot): Snapshot {
  const nulled = (key: string) => (row: Record<string, unknown>) => ({ ...row, [key]: null });
  return {
    ...before,
    organizations: before.organizations.map(nulled("default_proxy_id")),
    org_proxies: [],
    org_package_settings: before.org_package_settings.map(nulled("proxy_id")),
    space_packages: before.space_packages.map(nulled("proxy_id")),
    package_schedules: before.package_schedules.map(nulled("proxy_id_override")),
    api_keys: [
      { id: "key_0075_plain", scopes: ["agents:read"] },
      { id: "key_0075_proxy", scopes: ["agents:read", "runs:read"] },
    ],
    space_roles: [{ id: "srl_0075", permissions: ["agents:read"] }],
    oauth_clients: [
      { id: "occ_0075", scopes: ["openid"], client_credentials_scopes: ["agents:read"] },
    ],
    oauth_consents: [{ id: "ocs_0075", scopes: ["openid"] }],
    oauth_refresh_tokens: [{ id: "ort_0075", scopes: ["openid"] }],
    oauth_access_tokens: [{ id: "oat_0075", scopes: [] }],
    cli_refresh_tokens: [{ id: "crt_0075", scope: "openid agents:read" }],
    device_codes: [{ id: "dvc_0075", scope: "openid" }],
    audit_events: before.audit_events.map((row) => {
      const id = row.resource_id as string;
      return id in AUDIT_RETIRED ? { ...row, after: AUDIT_RETIRED[id] } : row;
    }),
  };
}

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const rows = async <R>(pg: PGlite, query: string) => (await pg.query<R>(query)).rows;
async function inspectDataDir<T>(dataDir: string, read: (pg: PGlite) => Promise<T>): Promise<T> {
  const pg = new PGlite(dataDir);
  try {
    return await read(pg);
  } finally {
    await pg.close();
  }
}
/** The embedded database at `dataDir`, opened per query: the script opens it in between. */
const onDisk = (dataDir: string): PendingDatabase => ({
  execute: (query) => inspectDataDir(dataDir, (pg) => drizzle(pg).execute(query)),
});

/** An embedded data directory the boot migrator built to the head, holding `FIXTURE`, closed. */
async function headDataDir(): Promise<string> {
  const pg = await journalPGlite({ ledger: true });
  let dump: Blob;
  try {
    expect(await rows(pg, RETIRED_SCHEMA)).toEqual(RETIRED_SCHEMA_COLUMNS);
    await pg.exec(FIXTURE + RUNS);
    await drizzle(pg).insert(orgProxies).values(CUSTOM_PROXIES);
    dump = await pg.dumpDataDir("none");
  } finally {
    await pg.close();
  }
  const dir = tempDir("pglite-0075-");
  const disk = new PGlite(dir, { loadDataDir: dump });
  await disk.waitReady;
  await disk.close();
  return dir;
}

/** The test's environment without a database, a proxy or a `.env`-loaded value of either. */
function scriptEnv(): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([k]) => !["DATABASE_URL", "PGLITE_DATA_DIR", "PROXY_URL", "SYSTEM_PROXIES"].includes(k),
    ),
  );
}

function run(
  database: { PGLITE_DATA_DIR: string } | { DATABASE_URL: string } | Record<string, never>,
  args: string[],
  env: Partial<typeof ENV>,
  exitCode: number,
): string[] {
  // A `cwd` holding no `.env`, so Bun loads none into the script.
  const proc = Bun.spawnSync(["bun", SCRIPT, ...args], {
    cwd: tempDir("cwd-0075-"),
    env: { ...scriptEnv(), ...env, ...database },
  });
  const lines = proc.stdout.toString().trimEnd().split("\n");
  expect({ exitCode: proc.exitCode, lines }).toMatchObject({ exitCode });
  return lines;
}

const snapshot = (dataDir: string) =>
  inspectDataDir(dataDir, async (pg) => {
    const out: Record<string, unknown> = {};
    for (const [key, query] of Object.entries(SNAPSHOT)) out[key] = await rows(pg, query);
    return out as Snapshot;
  });
const LEFT = RETIRED_RUN_PROXY_SELECTION.map(
  (r) => `SELECT '${r.table}.${r.column}' AS name
    WHERE EXISTS (SELECT 1 FROM ${r.table} WHERE ${retiredProxyWhere(r)})`,
).join("\nUNION ALL ");
/** The names of the retired items with something left. */
const leftOf = (dataDir: string) =>
  inspectDataDir(dataDir, async (pg) =>
    (await rows<{ name: string }>(pg, LEFT)).map((row) => row.name),
  );
const ALL_NAMES = RETIRED_RUN_PROXY_SELECTION.map((r) => `${r.table}.${r.column}`);

describe("0075 — retire the run proxy selection", () => {
  it("the boot refuses until it has run; the dry run lists every selection, grant and audit url without a URL or credential and writes nothing; --apply clears exactly those and lifts the refusal; a second --apply matches nothing", async () => {
    const dataDir = await headDataDir();
    const db = { PGLITE_DATA_DIR: dataDir };
    const guard = () => assertNoPendingDataScripts(dataDir, [ENTRY], onDisk(dataDir));
    const before = await snapshot(dataDir);
    expect(await leftOf(dataDir)).toEqual(ALL_NAMES);
    expect(await ENTRY.pending(onDisk(dataDir))).toBe(PENDING);
    await expect(guard()).rejects.toThrow(
      `${SCRIPT_PATH} (on upgrading to this release): ${PENDING} pending. Run proxy selection not retired`,
    );
    await expect(guard()).rejects.toThrow(`PGLITE_DATA_DIR=${dataDir} bun ${SCRIPT_PATH}`);

    const dry = run(db, [], ENV, 1);
    const text = dry.join("\n");
    for (const secret of SECRETS) expect(text).not.toContain(secret);
    expect(dry[0]).toBe("0075 — DRY RUN");
    for (const line of [
      "  PROXY_URL: an http:// URL, with credentials",
      '    system fr-res "Residential FR" (default, enabled)',
      '    system us-dc "US DC" (disabled)',
      '    today every run with no selection and no organization default leaves through system fr-res "Residential FR"',
      "  after the upgrade every run of every organization leaves through: PROXY_URL (http://, with credentials)",
      `organization ${ORG_A} (mig0075)`,
      '  custom proxies: 2 (1 enabled, 1 disabled): "Old" (disabled), "Paris"',
      `  default: custom ${PARIS} "Paris"`,
      `  organization level: ${AGENT} → system fr-res "Residential FR"`,
      `  space ${A_HOME} "Home": ${OTHER} → none (no proxy)`,
      `  space ${A_MINE} "Mine": ${AGENT} → custom ${OLD} "Old" (disabled)`,
      `  space ${A_TEAM} "Team": ${AGENT} → custom ${PARIS} "Paris"`,
      `  schedule sch_0075_on "Nightly" (${AGENT}, space ${A_TEAM}) ENABLED → custom ${PARIS} "Paris" — it may depend on a fixed IP; after the upgrade it leaves through PROXY_URL (http://, with credentials)`,
      `  schedule sch_0075_off "Paused" (${OTHER}, space ${A_HOME}) disabled → system fr-res "Residential FR"`,
      '  api key key_0075_proxy "Ops": proxies:read',
      "  space role srl_0075 (ops): proxies:write",
      `organization ${ORG_B} (other0075)`,
      '  custom proxies: 1 (1 enabled, 0 disabled): "Berlin"',
      "  default: dangling reference gone-proxy",
      `  space ${B_HOME} "Home": ${B_AGENT} → stale reference gone-proxy`,
      ...[
        "oauth_clients.scopes",
        "oauth_clients.client_credentials_scopes",
        "oauth_consents.scopes",
        "oauth_refresh_tokens.scopes",
        "oauth_access_tokens.scopes",
        "cli_refresh_tokens.scope",
        "device_codes.scope",
      ].map((column) => `${column}: 1 row(s) hold proxies:read|proxies:write|proxies:delete`),
      "audit_events.after: 3 proxy.created|proxy.updated event(s) record a proxy url",
      "custom proxies: 3, default pointers: 2, organization-level selections: 1, space-level selections: 4, schedule overrides: 2 (1 enabled), api keys: 1, space roles: 1",
      `left to retire: SYSTEM_PROXIES is set; in the database: ${ALL_NAMES.join(", ")}`,
    ]) {
      expect(dry).toContain(line);
    }
    expect(dry.at(-1)).toContain("0075: DRY RUN — nothing written");
    expect(await snapshot(dataDir)).toEqual(before);

    const applied = run(db, ["--apply"], ENV, 0);
    for (const secret of SECRETS) expect(applied.join("\n")).not.toContain(secret);
    expect(applied.filter((l) => / in \d+ row\(s\)$/.test(l))).toEqual([
      "  org_proxies.id: deleted in 3 row(s)",
      "  organizations.default_proxy_id: cleared in 2 row(s)",
      "  org_package_settings.proxy_id: cleared in 1 row(s)",
      "  space_packages.proxy_id: cleared in 4 row(s)",
      "  package_schedules.proxy_id_override: cleared in 2 row(s)",
      "  api_keys.scopes: cleared in 1 row(s)",
      "  oauth_clients.scopes: cleared in 1 row(s)",
      "  oauth_clients.client_credentials_scopes: cleared in 1 row(s)",
      "  oauth_consents.scopes: cleared in 1 row(s)",
      "  oauth_refresh_tokens.scopes: cleared in 1 row(s)",
      "  oauth_access_tokens.scopes: cleared in 1 row(s)",
      "  space_roles.permissions: cleared in 1 row(s)",
      "  cli_refresh_tokens.scope: cleared in 1 row(s)",
      "  device_codes.scope: cleared in 1 row(s)",
      "  audit_events.after: url removed in 3 row(s)",
    ]);
    expect(applied).toContain(
      "left in the environment, the operator's to change: SYSTEM_PROXIES is set",
    );
    expect(applied.at(-1)).toBe("0075: APPLIED — committed.");
    expect(await snapshot(dataDir)).toEqual(retired(before));
    expect(await leftOf(dataDir)).toEqual([]);
    expect(await guard()).toBeUndefined();

    const again = run(db, ["--apply"], ENV, 0);
    expect(again.filter((l) => / in \d+ row\(s\)$/.test(l))).toEqual([]);
    expect(await snapshot(dataDir)).toEqual(retired(before));

    // SYSTEM_PROXIES is still the operator's to remove, even as an empty list; once unset or
    // empty, nothing is left.
    expect(run(db, [], ENV, 1).at(-2)).toBe("left to retire: SYSTEM_PROXIES is set");
    const emptyList = run(db, [], { SYSTEM_PROXIES: "[]" }, 1);
    expect(emptyList).toContain(
      "  SYSTEM_PROXIES: 0 entry(ies), retired: the release does not read it, remove it from the environment",
    );
    expect(emptyList.at(-2)).toBe("left to retire: SYSTEM_PROXIES is set");
    expect(run(db, [], { SYSTEM_PROXIES: "" }, 0).at(-2)).toBe("nothing to retire");
    expect(run(db, [], { PROXY_URL: ENV.PROXY_URL }, 0).at(-2)).toBe("nothing to retire");
  }, 60_000);

  it("the unattended data-scripts step runs it with --apply and leaves nothing pending", async () => {
    const dataDir = await headDataDir();
    const before = await snapshot(dataDir);
    const ran: string[] = [];
    await applyPendingDataScripts(
      [ENTRY],
      onDisk(dataDir),
      async (script) => {
        ran.push(script);
        // As the service runs it: `--apply`, the platform's environment, no input.
        return Bun.spawn(["bun", resolve(REPO_ROOT, script), "--apply"], {
          cwd: tempDir("cwd-0075-"),
          env: { ...scriptEnv(), ...ENV, PGLITE_DATA_DIR: dataDir },
          stdout: "ignore",
          stderr: "ignore",
        }).exited;
      },
      (work) => work(),
    );
    expect(ran).toEqual([SCRIPT_PATH]);
    expect(await assertNoPendingDataScripts(dataDir, [ENTRY], onDisk(dataDir))).toBeUndefined();
    expect(await snapshot(dataDir)).toEqual(retired(before));
  }, 60_000);

  it("refuses an unknown flag and a database it was not named", () => {
    expect(run({}, ["--bogus"], {}, 2)[0]).toContain("usage:");
    expect(run({}, [], {}, 2)[0]).toContain("neither DATABASE_URL nor PGLITE_DATA_DIR is set");
  });
});

describe("0075 — the instance environment, never echoed", () => {
  it("judges PROXY_URL as the release reads it", () => {
    expect(readProxyUrl(undefined)).toEqual({ state: "unset" });
    expect(readProxyUrl("")).toEqual({ state: "empty" });
    expect(readProxyUrl(" \t")).toEqual({ state: "empty" });
    expect(readProxyUrl("http://u:p@h:1")).toEqual({ state: "usable", credentials: true });
    expect(readProxyUrl("http://:p@h:1")).toEqual({ state: "usable", credentials: true });
    expect(readProxyUrl(" http://h:1/ ")).toEqual({ state: "usable", credentials: false });
    expect(readProxyUrl("https://u:p@h:1")).toMatchObject({ state: "unusable" });
    expect(routeAfterUpgrade({ state: "unset" })).toBe(
      "direct, no upstream proxy (PROXY_URL is unset)",
    );
    expect(routeAfterUpgrade(readProxyUrl("https://u:p@h:1"))).toContain(
      "none until PROXY_URL is fixed",
    );
  });

  it("lists SYSTEM_PROXIES entries without their urls", () => {
    expect(readSystemProxies(undefined)).toEqual({ state: "unset" });
    expect(readSystemProxies("")).toEqual({ state: "unset" });
    expect(readSystemProxies("[]")).toEqual({ state: "listed", entries: [] });
    expect(readSystemProxies("[")).toEqual({ state: "unparseable" });
    expect(readSystemProxies('{"id": "x"}')).toEqual({ state: "unparseable" });
    expect(readSystemProxies(ENV.SYSTEM_PROXIES)).toEqual({
      state: "listed",
      entries: [
        { id: "fr-res", label: "Residential FR", isDefault: true, enabled: true },
        { id: "us-dc", label: "US DC", isDefault: false, enabled: false },
      ],
    });
  });
});

describeRequiresPostgres("0075 — on PostgreSQL", () => {
  it("on a database the boot migrator built, the dry run writes nothing and --apply clears everything retired", async () => {
    const name = `mig_0075_${crypto.randomUUID().replaceAll("-", "")}`;
    const admin = new SQL(process.env.DATABASE_URL!);
    await admin.unsafe(`CREATE DATABASE "${name}"`);
    const target = new URL(process.env.DATABASE_URL!);
    target.pathname = `/${name}`;
    const url = target.toString();
    const pg = new SQL(url);
    try {
      await applyCoreMigrations(url);
      expect(await pg.unsafe(RETIRED_SCHEMA)).toEqual(RETIRED_SCHEMA_COLUMNS);
      await pg.unsafe(FIXTURE + RUNS);
      await pg.unsafe(
        `INSERT INTO org_proxies (id, org_id, label, url_encrypted, enabled) VALUES
          ${CUSTOM_PROXIES.map((p) => `('${p.id}', '${p.orgId}', '${p.label}', '${p.urlEncrypted}', ${p.enabled ?? true})`).join(", ")}`,
      );
      const left = async () =>
        ((await pg.unsafe(LEFT)) as { name: string }[]).map((row) => row.name);

      const dry = run({ DATABASE_URL: url }, [], ENV, 1);
      for (const secret of SECRETS) expect(dry.join("\n")).not.toContain(secret);
      expect(await left()).toEqual(ALL_NAMES);
      run({ DATABASE_URL: url }, ["--apply"], ENV, 0);
      expect(await left()).toEqual([]);
      expect(
        await pg.unsafe("SELECT id, enabled, cron_expression FROM package_schedules ORDER BY id"),
      ).toEqual([
        { id: "sch_0075_off", enabled: false, cron_expression: "0 4 * * *" },
        { id: "sch_0075_on", enabled: true, cron_expression: "0 3 * * *" },
        { id: "sch_0075_plain", enabled: true, cron_expression: "0 5 * * *" },
      ]);
      expect(await pg.unsafe("SELECT id, proxy_label FROM runs ORDER BY id")).toEqual([
        { id: "run_0075_paris", proxy_label: "Paris" },
        { id: "run_0075_plain", proxy_label: null },
      ]);
    } finally {
      await pg.close();
      await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.close();
    }
  }, 120_000);
});
