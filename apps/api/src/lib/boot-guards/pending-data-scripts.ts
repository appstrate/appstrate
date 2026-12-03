// SPDX-License-Identifier: Apache-2.0

import { resolve } from "node:path";
import { sql, type SQL } from "drizzle-orm";
import { db, reservePgConnection, toRows } from "@appstrate/db/client";
import { withSessionAdvisoryLock } from "@appstrate/db/advisory-lock";
import { decryptCredentials } from "@appstrate/connect";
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

/**
 * Transitional boot refusals: one entry per one-off data script that must run before the
 * platform serves. Deleting an entry and its test case is the whole removal
 * (`docs/NO_TRANSITIONAL_CODE.md` §4).
 *
 * No ledger table: each `pending` predicate reads the data the script fixes, with EXACTLY the
 * script's own `WHERE`, so a half-applied script is caught and the script always clears the
 * refusal it causes. `0065` also acts beyond its predicate, while no space choice exists anywhere.
 */
export const PENDING_DATA_SCRIPTS: readonly PendingDataScript[] = [
  {
    script: "scripts/migration/0011-oauth-clients-self-service-fold.sql",
    after: "0057",
    // `pg_input_is_valid` included: a row whose `metadata` text is not JSON is one the fold
    // deliberately skips.
    pending: (database) =>
      count(
        database,
        sql`
      SELECT count(*)::int AS pending
      FROM oauth_clients
      WHERE self_service = false
        AND metadata IS NOT NULL
        AND pg_input_is_valid(metadata, 'jsonb')
        AND metadata::jsonb ->> 'selfService' = 'true'
    `,
      ),
    consequence:
      "Security control off: oauth clients carry the metadata key `selfService` while their " +
      "`self_service` column is still false (migration 0057 applied, the fold not). Until it runs, " +
      "/oauth2/token reads those self-registered (DCR/CIMD) clients as operator-provisioned and " +
      "stops confining their tokens to a single protected resource — each one may bind a token to " +
      "the whole platform audience and act across the REST API with the connecting user's full " +
      "authority.",
    removeWhen:
      "the PR that records `0011` as run: delete this entry, its test case and the README note.",
  },
  {
    script: "scripts/migration/0044-connection-shares.ts",
    after: "0089",
    // EXACTLY the `WHERE` with which `0044` empties the column: a target space it skips (deleted,
    // or of another organization) is emptied all the same. A fresh install never writes the column.
    pending: (database) =>
      count(
        database,
        sql`
      SELECT count(*)::int AS pending
      FROM integration_connections
      WHERE cardinality(shared_space_ids) > 0
    `,
      ),
    consequence:
      "Connection shares not copied: connections still hold space ids in " +
      "integration_connections.shared_space_ids (migration 0089 applied, `0044` not). Until it " +
      "runs, every one of those shares is invisible: the spaces they reach lose the connection, " +
      "and each schedule naming one is disabled at its next fire.",
    removeWhen:
      "the release that drops `integration_connections.shared_space_ids`: delete this entry and its test case.",
  },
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
    script: "scripts/migration/0058-model-credential-needs-reconnection-mirror.ts",
    after: "0114",
    // EXACTLY `0058`'s scan: an unflagged model credential whose blob still says flagged. A blob
    // that cannot be decrypted is not counted, as `0058` leaves it alone. The column is the only
    // authority on a model credential's death, so until this runs such a credential reads as alive.
    pending: async (database) => {
      const rows = toRows<{ blob: string }>(
        await database.execute(
          sql`SELECT credentials_encrypted AS blob FROM model_provider_credentials WHERE needs_reconnection = false`,
        ),
      );
      let pending = 0;
      for (const { blob } of rows) {
        try {
          if (decryptCredentials<{ needsReconnection?: boolean }>(blob).needsReconnection === true)
            pending++;
        } catch {
          // Unreadable: `0058` lists it and leaves it alone.
        }
      }
      return pending;
    },
    consequence:
      "Model credentials flagged dead only inside their encrypted blob (migration 0114 added the " +
      "column defaulting to false, `0058` not run). The column is the only authority on a model credential's death, " +
      "so until it runs those credentials read as alive and are used again.",
    removeWhen:
      "the release after the one that makes the column the only authority: delete this entry and its test case.",
  },
  {
    script: "scripts/migration/0059-personal-space-audience.ts",
    after: "0117",
    // EXACTLY what `0059` fixes: an organization package's row in a personal space outside its
    // home that no offer to that organization keeps (none, or a row that is not a decision about
    // it), plus the notifications of the retired kind.
    pending: (database) =>
      count(
        database,
        sql`
      SELECT (
        SELECT count(*) FROM space_packages sp
          JOIN spaces s ON s.id = sp.space_id AND s.owner_user_id IS NOT NULL
          JOIN packages p ON p.id = sp.package_id
          WHERE p.org_id IS NOT NULL
            AND p.org_id = s.org_id
            AND sp.space_id IS DISTINCT FROM p.home_space_id
            AND (sp.placed_by_offer = false OR NOT EXISTS (SELECT 1 FROM org_package_offers o
              WHERE o.org_id = s.org_id AND o.package_id = p.id))
      )::int + (SELECT count(*) FROM notifications WHERE type = 'package_shared')::int AS pending
    `,
      ),
    consequence:
      "Personal spaces still run packages the organization never offered (shares and integrations " +
      "switched on under the previous rule) and notifications of a retired kind remain (migration " +
      "0117 applied, `0059` not). The API refuses to switch such packages on again, so they must " +
      "be brought under the rule first.",
    removeWhen:
      "the release after the one that ships `0059`: delete this entry, its test case and the README note, " +
      "and add the drizzle migration that validates `notifications_type_valid` (a fresh install never ran `0059`).",
  },
  {
    script: "scripts/migration/0060-personal-space-preset-role.ts",
    after: "0118",
    // EXACTLY `0060`'s `WHERE`: a row still holding the retired document key.
    pending: (database) =>
      count(
        database,
        sql`SELECT count(*)::int AS pending FROM organizations WHERE org_settings ? 'personal_space_role'`,
      ),
    consequence:
      "Personal-space default roles not moved: organizations still hold `personal_space_role` in " +
      "org_settings (migration 0118 applied, `0060` not). Until it runs, every preset default below " +
      "`admin` is ignored and their members get `admin` in their personal space.",
    removeWhen: "the release after the one that ships `0060`: delete this entry and its test case.",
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
    script: "scripts/migration/0063-rename-default-scopes.ts",
    // No migration opens this window, the release does: `0121` is the newest one it applies.
    after: "0121",
    // EXACTLY what `0063` rewrites: a draft or a published manifest of an organization integration
    // with an auth carrying `default_scopes`.
    pending: (database) =>
      count(
        database,
        sql`
      WITH manifests AS (
        SELECT id AS package_id, draft_manifest AS manifest FROM packages
        UNION ALL
        SELECT package_id, manifest FROM package_versions
      )
      SELECT count(*)::int AS pending
      FROM manifests m
      JOIN packages p ON p.id = m.package_id
      WHERE p.type = 'integration' AND p.source <> 'system'
        AND jsonb_typeof(m.manifest -> 'auths') = 'object'
        AND EXISTS (
          SELECT 1 FROM jsonb_each(m.manifest -> 'auths') AS a(key, auth)
          WHERE jsonb_typeof(auth) = 'object' AND auth ? 'default_scopes')
    `,
      ),
    consequence:
      "Integration scopes not renamed: organization integration manifests still declare " +
      "`auths.<key>.default_scopes` (`0063` not run). Nothing reads that field, so every new " +
      "connection on such an auth is requested without the scopes it lists, and saving such a " +
      "draft is refused.",
    removeWhen:
      "the release after the one that ships `0063`: delete this entry and its test case, and with " +
      "them `findRetiredDefaultScopes` (`@appstrate/core/integration`), its tests, its two callers " +
      "(`checkManifest`, the bundle import preflight) and its sentence in `AGENTS.md`.",
  },
  {
    script: "scripts/migration/0064-flag-system-client-connections.ts",
    after: "0122",
    // EXACTLY `0064`'s `WHERE`: an unflagged connection whose `client_ref` is neither a client
    // row's UUID nor a client metadata document's URL, i.e. a `SYSTEM_INTEGRATIONS` client id.
    pending: (database) =>
      count(
        database,
        sql`SELECT count(*)::int AS pending FROM integration_connections
          WHERE client_ref IS NOT NULL
            AND NOT needs_reconnection
            AND client_ref !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            AND client_ref !~ '^https?://'`,
      ),
    consequence:
      "Connections minted by a platform client not flagged for reconnection: they are pinned to a " +
      "`SYSTEM_INTEGRATIONS` client id, which no longer names a client (`0064` not run). They would " +
      "read as healthy until their token expires, then fail every refresh.",
    removeWhen: "the release after the one that ships `0064`: delete this entry and its test case.",
  },
  {
    script: "scripts/migration/0065-explicit-oauth-client-defaults.ts",
    after: "0125",
    // `0065`'s `PENDING`, verbatim (its test holds the two equal): flagged space rows (steps a and
    // d) and org tiers with manual clients and none flagged (step c). Step b's fallback is not
    // counted: after the release a space with own clients, no choice and no org default is
    // legitimate (it chose to inherit, or its chosen client was deleted).
    pending: (database) =>
      count(
        database,
        sql`SELECT (
      (SELECT count(*) FROM integration_oauth_clients WHERE space_id IS NOT NULL AND is_default)
      + (SELECT count(*) FROM (
          SELECT DISTINCT g.org_id, g.integration_package_id, g.auth_key
          FROM integration_oauth_clients g
          WHERE g.space_id IS NULL
            AND NOT g.auto_provisioned
            AND NOT EXISTS (SELECT 1 FROM integration_oauth_clients f
              WHERE f.org_id = g.org_id AND f.space_id IS NULL
                AND f.integration_package_id = g.integration_package_id
                AND f.auth_key = g.auth_key
                AND f.is_default)
        ) AS unflagged)
    )::int AS pending`,
      ),
    consequence:
      "OAuth client defaults still implicit: space clients carry the default flag, and org tiers have no flagged client (migration 0125 applied, `0065` " +
      "not). The release reads an org default from its flag and a space default from the choice on its placement row, " +
      "so until it runs, spaces and organizations with several clients lose the default they had " +
      "and new connections are refused with `oauth_client_default_missing`.",
    removeWhen:
      "the release after the one that ships `0065`: delete this entry, its test case and the README note, " +
      "and add the drizzle migration adding `CHECK (space_id IS NULL OR NOT is_default)` on " +
      "`integration_oauth_clients` (validating, no data script: `0065` cleared every space flag).",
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
