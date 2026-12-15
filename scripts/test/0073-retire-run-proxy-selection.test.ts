// SPDX-License-Identifier: Apache-2.0

/**
 * Script `0073` on a database at drizzle `0133`, the last schema holding the proxy selection, as
 * an operator runs it before the migration that drops it: the dry run lists every selection and
 * grant without a URL or a credential and writes nothing; `--apply` clears exactly those, strips the
 * credentials the retired proxy routes recorded in the audit log, leaves every other setting,
 * input, schedule, scope and audit event as it was, and leaves `0134`'s precondition
 * (`retiredCondition`) false; a second `--apply` matches nothing. Drizzle `0134` refuses, applying
 * nothing, until it has run, then drops the selection and keeps the rest.
 */

import { describe, expect, it } from "bun:test";
import { SQL } from "bun";
import { CORE_MIGRATIONS_FOLDER } from "@appstrate/db/core-migrations";
import { describeRequiresPostgres } from "../../apps/api/test/helpers/tier.ts";
import {
  floorDataDir,
  inspectDataDir,
  migrateEmbeddedToHead,
  migratePostgres,
  rows,
  useTempDirs,
} from "./helpers/floor-database.ts";
import {
  readProxyUrl,
  readSystemProxies,
  RETIRED,
  retiredCondition,
  routeAfterUpgrade,
} from "../migration/0073-retire-run-proxy-selection.ts";

const SCRIPT = new URL("../migration/0073-retire-run-proxy-selection.ts", import.meta.url).pathname;
const THROUGH = "0133_integration_connection_reconnected_at";
const DROP = "0134_drop_run_proxy_selection";
/** `0134`'s refusal for `FIXTURE`, counts in `RETIRED` order. */
const REFUSAL =
  "the run proxy selection is still stored (org_proxies: 3, organizations.default_proxy_id: 2, " +
  "org_package_settings.proxy_id: 1, space_packages.proxy_id: 4, package_schedules.proxy_id_override: 2, " +
  "api_keys.scopes: 1, oauth_clients.scopes: 1, space_roles.permissions: 1, cli_refresh_tokens.scope: 1, " +
  "audit_events.url: 2): " +
  "run scripts/migration/0073-retire-run-proxy-selection.ts, dry run first, then --apply " +
  "(app stopped, pg_dump taken), then migrate again";
/** A migrator's refusal: drizzle's names the failed query and keeps the database's error as `cause`. */
const refusal = (error: unknown) => {
  const { message, cause } = error as Error & { cause?: Error };
  return `${message}\n${cause?.message ?? ""}`;
};
/** What `0134` drops, as `information_schema` lists it. */
const DROPPED_COLUMNS = `SELECT table_name || '.' || column_name AS c FROM information_schema.columns
  WHERE table_schema = 'public' AND (table_name = 'org_proxies'
    OR (table_name, column_name) IN (('organizations', 'default_proxy_id'),
      ('org_package_settings', 'proxy_id'), ('space_packages', 'proxy_id'),
      ('package_schedules', 'proxy_id_override'), ('runs', 'proxy_label')))
  ORDER BY 1`;

const USER = "usr_0073_owner";
const ORG_A = "e0000000-0000-4000-8000-000000000073";
const ORG_B = "e0000000-0000-4000-8000-000000000173";
const A_HOME = "spc_0073_a_home";
const A_TEAM = "spc_0073_a_team";
const A_MINE = "spc_0073_a_mine";
const B_HOME = "spc_0073_b_home";
const AGENT = "@mig0073/agent";
const OTHER = "@mig0073/other";
const B_AGENT = "@mig0073/b-agent";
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
/** What the retired proxy routes recorded, credentials in clear; the rest of the log is no proxy's. */
const AUDIT: [id: string, action: string, before: unknown, after: unknown][] = [
  [
    "aud_created",
    "proxy.created",
    null,
    { label: "Paris", url: "http://custuser:custpass@cust.example:1" },
  ],
  [
    "aud_updated",
    "proxy.updated",
    // Backslashes read as slashes: the WHATWG parser takes `custuser:custpass` as credentials.
    { url: "HTTP:\\\\custuser:custpass@cust.example:2" },
    { url: "socks5://custuser@cust.example:2/", enabled: true },
  ],
  ["aud_toggled", "proxy.updated", null, { enabled: false }],
  ["aud_plain", "proxy.created", null, { label: "Plain", url: "http://cust.example:3/a@b" }],
  ["aud_deleted", "proxy.deleted", null, null],
  ["aud_model", "model.created", null, { url: "http://custuser:custpass@cust.example:4" }],
];
/** `AUDIT` once `--apply` has stripped the credentials: only those `url` values differ. */
const AUDIT_STRIPPED: Record<string, { before: unknown; after: unknown }> = {
  aud_created: { before: null, after: { label: "Paris", url: "http://cust.example:1" } },
  aud_updated: {
    before: { url: "HTTP:\\\\cust.example:2" },
    after: { url: "socks5://cust.example:2/", enabled: true },
  },
};
/** Run history: `0134` drops its `proxy_label`, nothing else. */
const RUNS = `
  INSERT INTO runs (id, package_id, user_id, space_id, org_id, status, started_at, version_label,
      model_label, proxy_label) VALUES
    ('run_0073_paris', '${AGENT}', '${USER}', '${A_TEAM}', '${ORG_A}', 'success', now(), '1.0.0', 'Model T', 'Paris'),
    ('run_0073_plain', '${OTHER}', '${USER}', '${A_HOME}', '${ORG_A}', 'failed', now(), NULL, NULL, NULL);
`;
const RUN_HISTORY = "SELECT id, status, version_label, model_label FROM runs ORDER BY id";

const FIXTURE = `
  INSERT INTO "user" (id, name, email) VALUES ('${USER}', 'Owner', 'o-0073@test.com');
  INSERT INTO organizations (id, name, slug, default_proxy_id) VALUES
    ('${ORG_A}', 'Mig 0073', 'mig0073', '${PARIS}'), ('${ORG_B}', 'Other 0073', 'other0073', 'gone-proxy');
  INSERT INTO spaces (id, org_id, name, is_default) VALUES ('${A_HOME}', '${ORG_A}', 'Home', true),
    ('${A_TEAM}', '${ORG_A}', 'Team', false), ('${B_HOME}', '${ORG_B}', 'Home', true);
  INSERT INTO spaces (id, org_id, name, owner_user_id, visibility) VALUES
    ('${A_MINE}', '${ORG_A}', 'Mine', '${USER}', 'private');
  INSERT INTO packages (id, org_id, type, home_space_id) VALUES
    ('${AGENT}', '${ORG_A}', 'agent', '${A_HOME}'), ('${OTHER}', '${ORG_A}', 'agent', '${A_HOME}'),
    ('${B_AGENT}', '${ORG_B}', 'agent', '${B_HOME}');
  INSERT INTO org_proxies (id, org_id, label, url_encrypted, enabled) VALUES
    ('${PARIS}', '${ORG_A}', 'Paris', 'http://custuser:custpass@cust.example:1', true),
    ('${OLD}', '${ORG_A}', 'Old', 'http://custuser:custpass@cust.example:2', false),
    ('${BERLIN}', '${ORG_B}', 'Berlin', 'http://custuser:custpass@cust.example:3', true);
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
    ('sch_0073_on', '${AGENT}', '${USER}', '${ORG_A}', '${A_TEAM}', 'Nightly', true, NULL,
      '0 3 * * *', 'Europe/Paris', '{"q": 1}', 'model-s', '${PARIS}'),
    ('sch_0073_off', '${OTHER}', '${USER}', '${ORG_A}', '${A_HOME}', 'Paused', false, NULL,
      '0 4 * * *', 'UTC', NULL, NULL, 'fr-res'),
    ('sch_0073_plain', '${OTHER}', '${USER}', '${ORG_A}', '${A_HOME}', 'Plain', true, NULL,
      '0 5 * * *', 'UTC', NULL, NULL, NULL);
  INSERT INTO api_keys (id, org_id, space_id, name, key_hash, key_prefix, scopes) VALUES
    ('key_0073_proxy', '${ORG_A}', '${A_HOME}', 'Ops', 'h1', 'apst_1', '{agents:read,proxies:read,runs:read}'),
    ('key_0073_plain', '${ORG_B}', '${B_HOME}', 'Plain', 'h2', 'apst_2', '{agents:read}');
  INSERT INTO space_roles (id, org_id, key, name, permissions) VALUES
    ('srl_0073', '${ORG_A}', 'ops', 'Ops', '{agents:read,proxies:write}');
  INSERT INTO oauth_clients (id, client_id, redirect_uris, scopes) VALUES
    ('occ_0073', 'cli-0073', '{http://127.0.0.1/cb}', '{openid,proxies:delete}');
  INSERT INTO cli_refresh_tokens (id, token_hash, user_id, client_id, family_id, scope, expires_at) VALUES
    ('crt_0073', 'th', '${USER}', 'cli-0073', 'fam', 'openid  proxies:read agents:read', now() + interval '1 day');
  INSERT INTO audit_events (org_id, actor_type, actor_id, action, resource_type, resource_id, before, after) VALUES
    ${AUDIT.map(
      ([id, action, before, after]) =>
        `('${ORG_A}', 'user', '${USER}', '${action}', '${action.split(".")[0]}', '${id}', ${
          before === null ? "NULL" : json(before)
        }, ${after === null ? "NULL" : json(after)})`,
    ).join(",\n    ")};
`;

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
  oauth_clients: "SELECT id, scopes FROM oauth_clients ORDER BY id",
  cli_refresh_tokens: "SELECT id, scope FROM cli_refresh_tokens ORDER BY id",
  audit_events: `SELECT resource_id, action, resource_type, before, after FROM audit_events
    WHERE resource_id LIKE 'aud\\_%' ORDER BY resource_id`,
};
type Snapshot = Record<keyof typeof SNAPSHOT, Record<string, unknown>[]>;
/** `SNAPSHOT` on the schema `0134` leaves: every query but the dropped table and columns. */
const KEPT = Object.fromEntries(
  Object.entries(SNAPSHOT)
    .filter(([key]) => key !== "org_proxies")
    .map(([key, query]) => [
      key,
      query.replace(/, (?:default_proxy_id|proxy_id_override|proxy_id)(?=\s+FROM)/, ""),
    ]),
);
/** `retired(before)` without the dropped table and columns. */
function kept(before: Snapshot): Record<string, Record<string, unknown>[]> {
  const after: Record<string, Record<string, unknown>[]> = { ...retired(before) };
  delete after.org_proxies;
  for (const key of Object.keys(after)) {
    after[key] = after[key]!.map((row) => {
      const {
        default_proxy_id: _a,
        proxy_id: _b,
        proxy_id_override: _c,
        ...rest
      } = row as Record<string, unknown>;
      return rest;
    });
  }
  return after;
}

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
      { id: "key_0073_plain", scopes: ["agents:read"] },
      { id: "key_0073_proxy", scopes: ["agents:read", "runs:read"] },
    ],
    space_roles: [{ id: "srl_0073", permissions: ["agents:read"] }],
    oauth_clients: [{ id: "occ_0073", scopes: ["openid"] }],
    cli_refresh_tokens: [{ id: "crt_0073", scope: "openid agents:read" }],
    audit_events: before.audit_events.map((row) => ({
      ...row,
      ...AUDIT_STRIPPED[row.resource_id as string],
    })),
  };
}

const tempDir = useTempDirs();

function run(
  database: { PGLITE_DATA_DIR: string } | { DATABASE_URL: string } | Record<string, never>,
  args: string[],
  env: Partial<typeof ENV>,
  exitCode: number,
): string[] {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(
      ([k]) => !["DATABASE_URL", "PGLITE_DATA_DIR", "PROXY_URL", "SYSTEM_PROXIES"].includes(k),
    ),
  );
  // A `cwd` holding no `.env`, so Bun loads none into the script.
  const proc = Bun.spawnSync(["bun", SCRIPT, ...args], {
    cwd: tempDir("cwd-0073-"),
    env: { ...inherited, ...env, ...database },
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
/** The names of `RETIRED` whose `0134` precondition is true. */
const preconditions = (dataDir: string) =>
  inspectDataDir(dataDir, async (pg) => {
    const left: string[] = [];
    for (const r of RETIRED) {
      const [row] = await rows<{ left: boolean }>(pg, `SELECT ${retiredCondition(r)} AS left`);
      if (row!.left) left.push(`${r.table}.${r.column}`);
    }
    return left;
  });
const LEFT_BEFORE = [
  "org_proxies.id",
  "organizations.default_proxy_id",
  "org_package_settings.proxy_id",
  "space_packages.proxy_id",
  "package_schedules.proxy_id_override",
  "api_keys.scopes",
  "oauth_clients.scopes",
  "space_roles.permissions",
  "cli_refresh_tokens.scope",
  "audit_events.url",
];

describe("0073 — retire the run proxy selection", () => {
  it("the dry run lists every selection without a URL or credential and writes nothing; --apply clears exactly those; a second --apply matches nothing", async () => {
    const dataDir = await floorDataDir({
      through: THROUGH,
      fixture: FIXTURE,
      dir: tempDir("pglite-0073-"),
    });
    const db = { PGLITE_DATA_DIR: dataDir };
    const before = await snapshot(dataDir);
    expect(await preconditions(dataDir)).toEqual(LEFT_BEFORE);

    const dry = run(db, [], ENV, 1);
    const text = dry.join("\n");
    for (const secret of SECRETS) expect(text).not.toContain(secret);
    expect(dry[0]).toBe("0073 — DRY RUN");
    for (const line of [
      "  PROXY_URL: an http:// URL, with credentials",
      '    system fr-res "Residential FR" (default, enabled)',
      '    system us-dc "US DC" (disabled)',
      '    today every run with no selection and no organization default leaves through system fr-res "Residential FR"',
      "  after the upgrade every run of every organization leaves through: PROXY_URL (http://, with credentials)",
      `organization ${ORG_A} (mig0073)`,
      '  custom proxies: 2 (1 enabled, 1 disabled): "Old" (disabled), "Paris"',
      `  default: custom ${PARIS} "Paris"`,
      `  organization level: ${AGENT} → system fr-res "Residential FR"`,
      `  space ${A_HOME} "Home": ${OTHER} → none (no proxy)`,
      `  space ${A_MINE} "Mine": ${AGENT} → custom ${OLD} "Old" (disabled)`,
      `  space ${A_TEAM} "Team": ${AGENT} → custom ${PARIS} "Paris"`,
      `  schedule sch_0073_on "Nightly" (${AGENT}, space ${A_TEAM}) ENABLED → custom ${PARIS} "Paris" — it may depend on a fixed IP; after the upgrade it leaves through PROXY_URL (http://, with credentials)`,
      `  schedule sch_0073_off "Paused" (${OTHER}, space ${A_HOME}) disabled → system fr-res "Residential FR"`,
      '  api key key_0073_proxy "Ops": proxies:read',
      "  space role srl_0073 (ops): proxies:write",
      `organization ${ORG_B} (other0073)`,
      '  custom proxies: 1 (1 enabled, 0 disabled): "Berlin"',
      "  default: dangling reference gone-proxy",
      `  space ${B_HOME} "Home": ${B_AGENT} → stale reference gone-proxy`,
      "oauth_clients.scopes: 1 row(s) hold proxies:read|proxies:write|proxies:delete",
      "cli_refresh_tokens.scope: 1 row(s) hold proxies:read|proxies:write|proxies:delete",
      "audit_events.url: 2 proxy.created|proxy.updated event(s) record proxy credentials",
      "custom proxies: 3, default pointers: 2, organization-level selections: 1, space-level selections: 4, schedule overrides: 2 (1 enabled), api keys: 1, space roles: 1",
    ]) {
      expect(dry).toContain(line);
    }
    expect(dry.at(-1)).toContain("0073: DRY RUN — nothing written");
    expect(await snapshot(dataDir)).toEqual(before);

    const applied = run(db, ["--apply"], ENV, 0);
    for (const secret of SECRETS) expect(applied.join("\n")).not.toContain(secret);
    for (const line of [
      "  org_proxies.id: deleted in 3 row(s)",
      "  organizations.default_proxy_id: cleared in 2 row(s)",
      "  org_package_settings.proxy_id: cleared in 1 row(s)",
      "  space_packages.proxy_id: cleared in 4 row(s)",
      "  package_schedules.proxy_id_override: cleared in 2 row(s)",
      "  api_keys.scopes: cleared in 1 row(s)",
      "  space_roles.permissions: cleared in 1 row(s)",
      "  audit_events.url: credentials stripped in 2 row(s)",
      "left in the environment, the operator's to change: SYSTEM_PROXIES is set",
    ]) {
      expect(applied).toContain(line);
    }
    expect(applied.at(-1)).toBe("0073: APPLIED — committed.");
    expect(await snapshot(dataDir)).toEqual(retired(before));
    expect(await preconditions(dataDir)).toEqual([]);

    const again = run(db, ["--apply"], ENV, 0);
    expect(again.filter((l) => / in \d+ row\(s\)$/.test(l))).toEqual([]);
    expect(await snapshot(dataDir)).toEqual(retired(before));

    // SYSTEM_PROXIES is still the operator's to remove; once it is, nothing is left.
    expect(run(db, [], ENV, 1).at(-2)).toBe("left to retire: SYSTEM_PROXIES is set");
    expect(run(db, [], { PROXY_URL: ENV.PROXY_URL }, 0).at(-2)).toBe("nothing to retire");
  }, 60_000);

  it("drizzle 0134 refuses, applying nothing, while the selection is stored; after --apply it drops it and keeps every other setting and the run history", async () => {
    const dataDir = await floorDataDir({
      through: THROUGH,
      fixture: FIXTURE + RUNS,
      dir: tempDir("pglite-0134-"),
    });
    const before = await snapshot(dataDir);
    const history = await inspectDataDir(dataDir, (pg) => rows(pg, RUN_HISTORY));
    const lastApplied = `SELECT hash FROM "__drizzle_migrations" ORDER BY id DESC LIMIT 1`;

    const refused = await migrateEmbeddedToHead(dataDir).catch((e: unknown) => e);
    expect(refusal(refused)).toContain(REFUSAL);
    expect(await inspectDataDir(dataDir, (pg) => rows(pg, lastApplied))).toEqual([
      { hash: THROUGH },
    ]);
    expect(await snapshot(dataDir)).toEqual(before);

    run({ PGLITE_DATA_DIR: dataDir }, ["--apply"], { PROXY_URL: ENV.PROXY_URL }, 0);
    await migrateEmbeddedToHead(dataDir);
    await inspectDataDir(dataDir, async (pg) => {
      expect(await rows(pg, lastApplied)).toEqual([{ hash: DROP }]);
      expect(await rows(pg, DROPPED_COLUMNS)).toEqual([]);
      const after: Record<string, unknown> = {};
      for (const [key, query] of Object.entries(KEPT)) after[key] = await rows(pg, query);
      expect(after).toEqual(kept(before));
      expect(await rows(pg, RUN_HISTORY)).toEqual(history);
    });
  }, 60_000);

  it("refuses an unknown flag and a database it was not named", () => {
    expect(run({}, ["--bogus"], {}, 2)[0]).toContain("usage:");
    expect(run({}, [], {}, 2)[0]).toContain("neither DATABASE_URL nor PGLITE_DATA_DIR is set");
  });
});

describe("0073 — drizzle 0134's precondition", () => {
  it("is RETIRED's conditions, verbatim and no other", async () => {
    const migration = await Bun.file(`${CORE_MIGRATIONS_FOLDER}/${DROP}.sql`).text();
    for (const r of RETIRED) expect(migration).toContain(`CASE WHEN ${retiredCondition(r)}\n`);
    expect(migration.match(/CASE WHEN EXISTS/g)).toHaveLength(RETIRED.length);
  });
});

describe("0073 — the instance environment, never echoed", () => {
  it("judges PROXY_URL as the release reads it", () => {
    expect(readProxyUrl(undefined)).toEqual({ state: "unset" });
    expect(readProxyUrl("")).toEqual({ state: "empty" });
    expect(readProxyUrl(" \t")).toEqual({ state: "empty" });
    expect(readProxyUrl("http://u:p@h:1")).toEqual({ state: "usable", credentials: true });
    expect(readProxyUrl("http://:p@h:1")).toEqual({ state: "usable", credentials: true });
    expect(readProxyUrl(" http://h:1/ ")).toEqual({ state: "usable", credentials: false });
    const scheme =
      "must use the http:// scheme (https://, socks and other schemes are not supported)";
    const refused: [raw: string, reason: string][] = [
      ["https://u:p@h:1", scheme],
      ["socks5://h:1", scheme],
      ["user:pass@host:1", scheme],
      ["not a url", "is not a valid URL"],
      ["http://h:3128/path", "must not carry a path"],
      ["http://h:3128?x=1", "must not carry a query"],
      ["http://h:3128#f", "must not carry a fragment"],
      ["http://us%3Ar:p@h:1", "user name must not contain ':'"],
      ["http://u%ZZ:p@h:1", "credentials are not valid percent-encoding"],
      ["http://h:0", "port must be between 1 and 65535"],
    ];
    expect(refused.map(([raw]) => readProxyUrl(raw))).toEqual(
      refused.map(([, reason]) => ({ state: "unusable", reason })),
    );
    expect(routeAfterUpgrade({ state: "unset" })).toBe(
      "direct, no upstream proxy (PROXY_URL is unset)",
    );
    expect(routeAfterUpgrade(readProxyUrl("https://u:p@h:1"))).toContain(
      "none until PROXY_URL is fixed",
    );
  });

  it("lists SYSTEM_PROXIES entries without their urls", () => {
    expect(readSystemProxies(undefined)).toEqual({ state: "unset" });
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

describeRequiresPostgres("0073 — on PostgreSQL", () => {
  it("drizzle 0134 refuses, applying nothing; the dry run writes nothing; --apply clears the selection and 0134 then applies", async () => {
    const name = `mig_0073_${crypto.randomUUID().replaceAll("-", "")}`;
    const admin = new SQL(process.env.DATABASE_URL!);
    await admin.unsafe(`CREATE DATABASE "${name}"`);
    const target = new URL(process.env.DATABASE_URL!);
    target.pathname = `/${name}`;
    const url = target.toString();
    const pg = new SQL(url);
    try {
      await migratePostgres(url, THROUGH);
      await pg.unsafe(FIXTURE);
      const left = async () => {
        const names: string[] = [];
        for (const r of RETIRED) {
          const [row] = await pg.unsafe(`SELECT ${retiredCondition(r)} AS left`);
          if (row.left) names.push(`${r.table}.${r.column}`);
        }
        return names;
      };
      const applied = () =>
        pg.unsafe(`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`);
      const [atThrough] = await applied();
      const refused = await migratePostgres(url, DROP).catch((e: unknown) => e);
      expect(refusal(refused)).toContain(REFUSAL);
      expect(await applied()).toEqual([atThrough]);

      const dry = run({ DATABASE_URL: url }, [], ENV, 1);
      for (const secret of SECRETS) expect(dry.join("\n")).not.toContain(secret);
      expect(await left()).toEqual(LEFT_BEFORE);
      run({ DATABASE_URL: url }, ["--apply"], ENV, 0);
      expect(await left()).toEqual([]);
      await migratePostgres(url, DROP);
      expect(await applied()).toEqual([{ n: atThrough.n + 1 }]);
      expect(await pg.unsafe(DROPPED_COLUMNS)).toEqual([]);
      expect(
        await pg.unsafe("SELECT id, enabled, cron_expression FROM package_schedules ORDER BY id"),
      ).toEqual([
        { id: "sch_0073_off", enabled: false, cron_expression: "0 4 * * *" },
        { id: "sch_0073_on", enabled: true, cron_expression: "0 3 * * *" },
        { id: "sch_0073_plain", enabled: true, cron_expression: "0 5 * * *" },
      ]);
    } finally {
      await pg.close();
      await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.close();
    }
  }, 120_000);
});
