// SPDX-License-Identifier: Apache-2.0

import { resolve } from "node:path";
import { sql, type SQL } from "drizzle-orm";
import { db, reservePgConnection, toRows } from "@appstrate/db/client";
import { withSessionAdvisoryLock } from "@appstrate/db/advisory-lock";
import { logger } from "../logger.ts";

/** `database` is injected for tests that probe a second embedded database. */
export type PendingDatabase = { execute(query: SQL): PromiseLike<unknown> };

export interface PendingDataScript {
  /** Repo-relative path of the one-off script in `scripts/migration/` (`.ts` or `.sql`). */
  script: string;
  /** The drizzle migration whose application opened the window, e.g. `"0089"`. */
  after: string;
  /** Rows the script still has to fix on `database`; `0` once it has run (or never had to). */
  pending(database: PendingDatabase): Promise<number>;
  /** What is broken until the script runs. Shown to the operator verbatim. */
  consequence: string;
  /** The written condition under which this entry is deleted (§4). */
  removeWhen: string;
}

async function count(database: PendingDatabase, query: SQL): Promise<number> {
  const [row] = toRows<{ pending: number }>(await database.execute(query));
  return row?.pending ?? 0;
}

export const RETIRED_PROXY_PERMISSIONS = [
  "proxies:read",
  "proxies:write",
  "proxies:delete",
] as const;

export interface RetiredProxyItem {
  table: string;
  column: string;
  /**
   * `rows`: the table goes whole; `selection`: a proxy id; `array` / `delimited`: a permission
   * column; `audit-url`: the `url`, credentials included, a proxy route recorded in `after`.
   */
  kind: "rows" | "selection" | "array" | "delimited" | "audit-url";
  /** The table carries an `updated_at` the write bumps. */
  touch: boolean;
}

/**
 * What `scripts/migration/0073-retire-run-proxy-selection.ts` retires, in its order, which it
 * imports: the `0073` entry counts exactly what the script clears. Deleted with that entry.
 */
export const RETIRED_RUN_PROXY_SELECTION: readonly RetiredProxyItem[] = [
  { table: "org_proxies", column: "id", kind: "rows", touch: false },
  { table: "organizations", column: "default_proxy_id", kind: "selection", touch: true },
  { table: "org_package_settings", column: "proxy_id", kind: "selection", touch: true },
  { table: "space_packages", column: "proxy_id", kind: "selection", touch: true },
  { table: "package_schedules", column: "proxy_id_override", kind: "selection", touch: true },
  { table: "api_keys", column: "scopes", kind: "array", touch: false },
  { table: "oauth_clients", column: "scopes", kind: "array", touch: false },
  { table: "oauth_clients", column: "client_credentials_scopes", kind: "array", touch: false },
  { table: "oauth_consents", column: "scopes", kind: "array", touch: false },
  { table: "oauth_refresh_tokens", column: "scopes", kind: "array", touch: false },
  { table: "oauth_access_tokens", column: "scopes", kind: "array", touch: false },
  { table: "space_roles", column: "permissions", kind: "array", touch: true },
  { table: "cli_refresh_tokens", column: "scope", kind: "delimited", touch: false },
  { table: "device_codes", column: "scope", kind: "delimited", touch: false },
  { table: "audit_events", column: "after", kind: "audit-url", touch: false },
];

/** The row-level condition of `r`: what `0073 --apply` removes. */
export function retiredProxyWhere(r: RetiredProxyItem): string {
  switch (r.kind) {
    case "rows":
      return "TRUE";
    case "selection":
      return `${r.column} IS NOT NULL`;
    case "array":
      return `${r.column} && ARRAY[${RETIRED_PROXY_PERMISSIONS.map((p) => `'${p}'`).join(", ")}]::text[]`;
    case "delimited":
      return `${r.column} ~ '(^|\\s)proxies:(read|write|delete)(\\s|$)'`;
    case "audit-url":
      return `resource_type = 'proxy' AND action IN ('proxy.created', 'proxy.updated') AND ${r.column} ? 'url'`;
  }
}

/**
 * Transitional boot refusals: one entry per one-off data script that must run before the
 * platform serves. Deleting an entry and its test case is the whole removal
 * (`docs/NO_TRANSITIONAL_CODE.md` §4).
 *
 * No ledger table: each `pending` predicate reads the data the script fixes, with EXACTLY the
 * script's own `WHERE`, so a half-applied script is caught and the script always clears the
 * refusal it causes.
 */
export const PENDING_DATA_SCRIPTS: readonly PendingDataScript[] = [
  {
    script: "scripts/migration/0048-fold-package-shares.ts",
    after: "0100",
    pending: (database) =>
      count(database, sql`SELECT count(*)::int AS pending FROM package_shares`),
    consequence:
      "Package shares not folded: package_shares still holds rows (migration 0100 applied, `0048` " +
      "not). Until it runs, every package shared but never activated is gone from the space it was " +
      "shared with.",
    removeWhen: "the release that drops `package_shares`: delete this entry and its test case.",
  },
  {
    script: "scripts/migration/0062-model-configs.ts",
    after: "0119",
    // EXACTLY what `0062` fills: a connection or an organization model with no configuration.
    pending: (database) =>
      count(
        database,
        sql`SELECT ((SELECT count(*) FROM model_provider_credentials WHERE config_id IS NULL)
          + (SELECT count(*) FROM org_models WHERE config_id IS NULL))::int AS pending`,
      ),
    consequence:
      "Model configurations not filled: connections or organization models have no `config_id` " +
      "(migration 0119 applied, `0062` not). Every model is served through its configuration's " +
      "connections, so such a model resolves to no connection and such a connection serves nothing.",
    removeWhen:
      "the release after the one that ships `0062`: delete this entry, its test case and the README note, " +
      "and add the drizzle migration that makes both `config_id` columns NOT NULL and drops " +
      "`model_provider_credentials.base_url_override`, `org_models.provider_id` and `org_models.credential_id`.",
  },
  {
    script: "scripts/migration/0073-retire-run-proxy-selection.ts",
    after: "0134",
    // `RETIRED_RUN_PROXY_SELECTION`, each with `retiredProxyWhere`: what `0073` clears.
    pending: (database) =>
      count(
        database,
        sql.raw(
          `SELECT (${RETIRED_RUN_PROXY_SELECTION.map(
            (r) => `(SELECT count(*) FROM ${r.table} WHERE ${retiredProxyWhere(r)})`,
          ).join(" + ")})::int AS pending`,
        ),
      ),
    consequence:
      "Run proxy selection not retired: custom proxies, an organization default, a package's or " +
      "a schedule's proxy choice, `proxies:*` grants or proxy audit urls are still stored. This " +
      "release reads none of it: every run leaves through `PROXY_URL` (or none), the choices " +
      "silently ignored, and a stored audit url may carry a proxy's credentials in clear.",
    removeWhen:
      "the release after the one that ships `0073`: delete this entry, " +
      "`RETIRED_RUN_PROXY_SELECTION`, `retiredProxyWhere`, `RETIRED_PROXY_PERMISSIONS` and their " +
      "test, and script `0073` with them (it imports them), and add the drizzle migration " +
      'scripts/migration/README.md gives in "0073", with the RETIRED declarations of the TS ' +
      "schema, the `org_proxies` entry of `ENCRYPTED_COLUMNS` and `proxyId` in `StoredOrgField`.",
  },
];

function commandFor(script: string, embeddedDataDir: string | null): string {
  if (script.endsWith(".sql")) return `apply ${script} to this database`;
  const run = `bun ${script}`;
  return embeddedDataDir === null
    ? `run \`${run}\` (dry run), then \`${run} --apply\`, with this DATABASE_URL`
    : `run \`PGLITE_DATA_DIR=${embeddedDataDir} ${run}\` (dry run), then the same with ` +
        "`--apply`, from the platform's directory while it is stopped (an embedded database " +
        "opens in one process at a time)";
}

/** Runs one data script with `--apply` and resolves its exit code. Injected for tests. */
export type DataScriptRunner = (script: string) => Promise<number>;

/** Runs `work` while holding the data-script lock. Injected for tests. */
export type DataScriptLock = (work: () => Promise<void>) => Promise<void>;

/** `scripts/` sits at the repository root, five levels above this file (also `/app` in the image). */
const REPO_ROOT = resolve(import.meta.dir, "../../../../..");

/** The script runs in a process of its own, with this process's environment, from the repo root. */
const runDataScript: DataScriptRunner = (script) =>
  Bun.spawn([process.execPath, script, "--apply"], {
    cwd: REPO_ROOT,
    env: process.env,
    stdout: "inherit",
    stderr: "inherit",
  }).exited;

/** Session-level advisory lock serializing two releases that start together. Arbitrary, unique. */
const DATA_SCRIPTS_LOCK_KEY = 7246811234567891n;

/** Held on one reserved connection: lock and unlock must hit the same session. */
const withDataScriptLock: DataScriptLock = async (work) => {
  const reserved = await reservePgConnection();
  if (!reserved) throw new Error("applying data scripts requires DATABASE_URL (PostgreSQL)");
  try {
    await withSessionAdvisoryLock(reserved.sql, DATA_SCRIPTS_LOCK_KEY, work);
  } finally {
    reserved.release();
  }
};

/**
 * The release step under `MIGRATIONS_DATA_SCRIPTS=apply-disposable-data` (a deployment whose data is disposable,
 * never production; the compose `appstrate-data-scripts` service, `apps/api/src/apply-data-scripts.ts`): run every pending TypeScript entry of
 * {@link PENDING_DATA_SCRIPTS} with `--apply`, in list order, each re-checked just before it runs,
 * under an advisory lock. A `.sql` entry is left pending for {@link assertNoPendingDataScripts},
 * which the caller runs next. A script that exits non-zero throws. `scripts`, `database`, `run`
 * and `lock` are injected for tests.
 */
export async function applyPendingDataScripts(
  scripts: readonly PendingDataScript[] = PENDING_DATA_SCRIPTS,
  database: PendingDatabase = db,
  run: DataScriptRunner = runDataScript,
  lock: DataScriptLock = withDataScriptLock,
): Promise<void> {
  await lock(async () => {
    for (const entry of scripts) {
      const pending = await entry.pending(database);
      if (pending === 0) continue;
      if (entry.script.endsWith(".sql")) {
        logger.warn("Data script not applied: only TypeScript scripts are applied automatically", {
          script: entry.script,
          pending,
        });
        continue;
      }
      logger.warn(
        "Applying a pending data script (MIGRATIONS_DATA_SCRIPTS=apply-disposable-data)",
        {
          script: entry.script,
          pending,
        },
      );
      const code = await run(entry.script);
      if (code !== 0) {
        throw new Error(
          `${entry.script} --apply exited ${code} (MIGRATIONS_DATA_SCRIPTS=apply-disposable-data): its output is above. ` +
            "Fix the data or the script, or reset this deployment's database, then redeploy.",
        );
      }
    }
  });
}

/**
 * Refuse to boot while any entry of {@link PENDING_DATA_SCRIPTS} is pending. ONE error lists
 * them all, so an operator clears the window in one pass. The command it prints targets this
 * process's database (`DATABASE_URL`, or `PGLITE_DATA_DIR` when `embeddedDataDir` is set).
 * `scripts` and `database` are injected for tests.
 */
export async function assertNoPendingDataScripts(
  embeddedDataDir: string | null,
  scripts: readonly PendingDataScript[] = PENDING_DATA_SCRIPTS,
  database: PendingDatabase = db,
): Promise<void> {
  const counts = await Promise.all(scripts.map((entry) => entry.pending(database)));
  const lines: string[] = [];
  scripts.forEach((entry, i) => {
    const pending = counts[i]!;
    if (pending === 0) return;
    lines.push(
      `- ${entry.script} (after drizzle ${entry.after}): ${pending} pending. ` +
        `${entry.consequence} To clear it: ${commandFor(entry.script, embeddedDataDir)}.`,
    );
  });
  if (lines.length === 0) return;

  throw new Error(
    `Pending one-off data script(s):\n${lines.join("\n")}\n` +
      "Refusing to boot until each script above has run: run them, then restart.",
  );
}
