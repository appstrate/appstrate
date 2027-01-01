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
  /**
   * What opened the window: the drizzle migration whose application did (`{ migration: "0089" }`),
   * or `"upgrade"` when the release ships no migration and its first boot opens it.
   */
  opens: { migration: string } | "upgrade";
  /** Rows the script still has to fix on `database`; `0` once it has run (or never had to). */
  pending(database: PendingDatabase): Promise<number>;
  /** What is broken until the script runs. Shown to the operator verbatim. */
  consequence: string;
  /** The condition under which this entry is deleted (§4), and everything that goes with it. */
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
 * What `scripts/migration/0075-retire-run-proxy-selection.ts` retires, in its order, which it
 * imports: the `0075` entry counts exactly what the script clears. Deleted with that entry.
 * `device_codes.scope` is not in it: `/device/code` stores the scope an anonymous caller posts, so
 * counting it would let one request refuse the next boot, and the token exchange narrows it to
 * the client's scopes.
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
  { table: "audit_events", column: "after", kind: "audit-url", touch: false },
];

/** The row-level condition of `r`: what `0075 --apply` removes. */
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
 * What `scripts/migration/0071-declare-sandbox.ts` writes and selects, which it imports: the
 * `0071` entry counts exactly what the script rewrites. Deleted with that entry.
 */
export const SANDBOX_DECLARATION = {
  /** The integration every agent stored before the release declares, required, and its range. */
  id: "@appstrate/sandbox",
  range: "^1.0.0",
  /**
   * Over `packages p` and the manifest column `m` of `p` or of one of its versions: an agent
   * manifest that does not declare the sandbox, required, while the release has never served this
   * database. Its first boot syncs the sandbox system package (`syncSystemPackagesToDb`, after
   * this guard), so once that row exists the window is closed for good: whatever is saved or
   * imported afterwards is an author's choice nothing counts or rewrites. An agent is the
   * package's `type` (the agent index and every package door key on it; a write keeps the
   * manifest's `type` equal to it); an inline run's shadow (`ephemeral`) is no agent of anyone's.
   * A personal assistant is no agent of the previous release's either: `0078` creates them before
   * that first boot, without the sandbox.
   * A NULL column (a package with no draft) holds no manifest; any other non-object is one the
   * script reports malformed and leaves, so it is counted until fixed by hand.
   */
  undeclared(m: string): SQL {
    const id = SANDBOX_DECLARATION.id;
    const col = sql.raw(m);
    return sql`(p.type = 'agent' AND NOT p.ephemeral AND ${col} IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM packages sb WHERE sb.id = ${id} AND sb.source = 'system')
      AND NOT EXISTS (SELECT 1 FROM spaces s WHERE s.assistant_package_id = p.id)
      AND NOT COALESCE(
        jsonb_typeof(${col} -> 'dependencies' -> 'integrations' -> ${id}::text) = 'string'
          AND ${col} -> 'integrations_configuration' -> ${id}::text -> 'required' = 'true'::jsonb,
        false))`;
  },
};

/**
 * What `scripts/migration/0074-unified-transcript.ts` selects, which it imports: the `0074` entry
 * counts exactly what the script converts. Deleted with that entry.
 */
export const UNIFIED_TRANSCRIPT = {
  /**
   * Over `chat_sessions s`: a conversation the chat stored as `chat_messages` that holds no
   * transcript entry yet. One the script cannot convert keeps no entry, so it stays counted until
   * fixed by hand; one that converts to nothing loses its `chat_messages` rows, so it is not.
   */
  unconverted: sql`(EXISTS (SELECT 1 FROM chat_messages m WHERE m.session_id = s.id)
    AND NOT EXISTS (SELECT 1 FROM transcript_entries t WHERE t.chat_session_id = s.id))`,
};

/**
 * Over `org_members m`: a member with no live personal space, what
 * `scripts/migration/0076-provision-personal-spaces.ts` provisions, which imports it: the `0076`
 * entry counts exactly that. Every membership write provisions one in its own transaction, so none
 * appears afterwards. Deleted with that entry.
 */
export const MISSING_PERSONAL_SPACE: SQL = sql`(NOT EXISTS (SELECT 1 FROM spaces s
  WHERE s.org_id = m.org_id AND s.owner_user_id = m.user_id AND s.orphaned_at IS NULL))`;

/**
 * Over `chat_sessions s`: a conversation whose newest turn is not a run, what
 * `scripts/migration/0078-chat-conversations-to-runs.ts` converts, which imports it. A conversation
 * is converted whole and later messages come after it, so its newest turn tells for all of them,
 * whatever its length; an entry of the conversation alone (a notice) is no turn. Deleted with that
 * entry.
 */
export const TURNS_NOT_RUNS: SQL = sql`COALESCE((
  SELECT t.run_id IS NULL FROM transcript_entries t
  WHERE t.chat_session_id = s.id AND (t.run_id IS NOT NULL OR starts_with(t.turn_id, 'trn_'))
  ORDER BY t.id DESC LIMIT 1), false)`;

/**
 * Over `chat_sessions s` and the author's personal space `sp`: whether the boot waits for `s` to be
 * converted, read by the `0078` entry and by the script's dry run. The author was there when it was
 * last used, or nothing is converted yet. Once something is, one who left and came back holds up no
 * boot: the script left their conversations because they were gone. Deleted with that entry.
 */
export const CONVERSION_AWAITED: SQL = sql`(sp.created_at <= s.updated_at
  OR EXISTS (SELECT 1 FROM org_members m
    WHERE m.org_id = s.org_id AND m.user_id = s.user_id AND m.joined_at <= s.updated_at)
  OR NOT EXISTS (SELECT 1 FROM runs WHERE message_session_id IS NOT NULL))`;

/**
 * What `scripts/migration/0079-direct-call-out-of-drafts.ts` takes out and selects, which it
 * imports: the `0079` entry counts exactly the drafts the script rewrites. Deleted with that entry.
 */
export const DIRECT_CALL_SELECTION = {
  integration: "@appstrate/platform",
  tool: "call_integration_tool",
  /**
   * Over `packages p`: an agent's draft that selects the tool. An inline run's shadow
   * (`ephemeral`) is no draft anyone edits. `@>` between arrays: a selection that is no list
   * (`"*"`) never matches.
   */
  drafts: sql`(p.type = 'agent' AND NOT p.ephemeral AND COALESCE(
    p.draft_manifest #> '{integrations_configuration,@appstrate/platform,tools}'
      @> '["call_integration_tool"]'::jsonb, false))`,
};

/**
 * The integrations the release that ships `scripts/migration/0080-retire-api-integrations.ts` no
 * longer carries, which the script imports. Removing an archive leaves its `packages` row, so a
 * retired one would stay in every organization's catalogue. Deleted with the `0080` entry.
 */
export const RETIRED_API_INTEGRATIONS = [
  "@appstrate/airtable",
  "@appstrate/calendly",
  "@appstrate/canva",
  "@appstrate/dropbox",
  "@appstrate/fathom",
  "@appstrate/firecrawl",
  "@appstrate/github",
  "@appstrate/google-calendar",
  "@appstrate/google-sheets",
  "@appstrate/intercom",
  "@appstrate/jira",
  "@appstrate/mailchimp",
  "@appstrate/notion",
  "@appstrate/stripe",
] as const;

/** Over a `line` of a stored `history`: a message, which is a role, a text and nothing else. */
const HISTORY_LINE = sql`(CASE jsonb_typeof(line) WHEN 'object' THEN
  line ->> 'role' IN ('user', 'assistant') AND jsonb_typeof(line -> 'text') = 'string'
  AND line - 'role' - 'text' = '{}' END IS TRUE)`;

/** Over `runs r`: the `history` of its input is a list of messages, or an empty one. */
const HISTORY = sql`(CASE jsonb_typeof(r.input -> 'history') WHEN 'array' THEN NOT EXISTS (
  SELECT 1 FROM jsonb_array_elements(r.input -> 'history') line WHERE NOT ${HISTORY_LINE})
  ELSE false END)`;

/**
 * Every assistant, with its `former` fields: `message` and `history`, which the platform gave it, in
 * its definition still or not. One that has another form there is a parameter its owner wrote instead.
 */
const ASSISTANTS = sql`(SELECT p.id, p.org_id, s.id AS space_id, p.draft_manifest AS manifest, ARRAY(
    SELECT name FROM jsonb_each('{
      "message": {"type": "string", "maxLength": 100000},
      "history": {"type": "array", "items": {"properties": {"role": {}, "text": {}}}}}') given(name, form)
    WHERE (p.draft_manifest #> '{input,schema,properties}' -> name @> form) IS NOT FALSE) AS former
  FROM spaces s JOIN packages p ON p.id = s.assistant_package_id)`;

/** Over an assistant `a`: it declares no message, and holds a former field. */
const ASSISTANT_DEFINITIONS = sql`(a.manifest #> '{_meta,dev.appstrate/interaction,message}' IS NULL
  AND a.manifest #> '{input,schema,properties}' ?| a.former)`;

/** Over an assistant `a`: it requires a message, or will once `0081` has run. */
const MESSAGE_REQUIRED = sql`(${ASSISTANT_DEFINITIONS} OR a.manifest @>
  '{"_meta": {"dev.appstrate/interaction": {"message": {"required": true}}}}')`;

/**
 * Over a schedule `ps` of an assistant `a`: its text, blank or not, is still in its input. A schedule
 * or a run that has a message was written by this release: what its input holds is parameters.
 */
const ASSISTANT_SCHEDULES = sql`(ps.package_id = a.id AND ps.message IS NULL AND ${MESSAGE_REQUIRED}
  AND 'message' = ANY (a.former) AND jsonb_typeof(ps.input -> 'message') = 'string')`;

/**
 * Each former field still in the input of a run outside the chat, both being former once its
 * assistant is no more. `told`: it holds what the platform took there, a text or a list of messages.
 */
const ASSISTANT_RUN_FIELDS = sql`(SELECT r.id, name,
    CASE name WHEN 'message' THEN jsonb_typeof(r.input -> name) = 'string' ELSE ${HISTORY} END AS told
  FROM runs r LEFT JOIN ${ASSISTANTS} a ON a.id = r.package_id
    CROSS JOIN LATERAL unnest(COALESCE(a.former, '{message,history}')) name
  WHERE r.of_assistant AND r.message_session_id IS NULL AND r.message IS NULL AND r.input ? name
    AND (a.id IS NULL OR ${MESSAGE_REQUIRED}))`;

/**
 * What `scripts/migration/0081-assistant-message.ts` moves, which it imports: while it is `awaited`,
 * the `0081` entry counts exactly the rows the script changes. The schedules and runs of an
 * assistant that may be launched without a message are out of it: what they hold under either name
 * is a parameter its owner named so.
 */
export const ASSISTANT_MESSAGE = {
  /**
   * An assistant in the old form that nobody saved: `createOrgItem` writes both dates as one, a save
   * a later `updated_at`. Only a build of `main` leaves one and no request can: what a member saves
   * never keeps the platform from starting. For the boot alone: the script converts every row.
   */
  awaited: sql`EXISTS (SELECT 1 FROM ${ASSISTANTS} a JOIN packages p ON p.id = a.id
    WHERE ${ASSISTANT_DEFINITIONS} AND p.updated_at = p.created_at)`,
  assistants: ASSISTANTS,
  definitions: ASSISTANT_DEFINITIONS,
  required: MESSAGE_REQUIRED,
  schedules: ASSISTANT_SCHEDULES,
  runFields: ASSISTANT_RUN_FIELDS,
  /** How many rows are in the old form, awaited or not. */
  left: sql`((SELECT count(*) FROM ${ASSISTANTS} a WHERE ${ASSISTANT_DEFINITIONS})
    + (SELECT count(*) FROM package_schedules ps, ${ASSISTANTS} a WHERE ${ASSISTANT_SCHEDULES})
    + (SELECT count(DISTINCT id) FROM ${ASSISTANT_RUN_FIELDS} field WHERE told))::int`,
};

/**
 * Transitional boot refusals: one entry per one-off data script that must run before the
 * platform serves. An entry goes with everything its `removeWhen` names, once the upgrade floor
 * reaches the release that shipped it (`docs/NO_TRANSITIONAL_CODE.md`, "How to retire").
 *
 * No ledger table: each `pending` predicate reads the data the script fixes, with EXACTLY the
 * script's own `WHERE`, so a half-applied script is caught and the script always clears the
 * refusal it causes.
 */
export const PENDING_DATA_SCRIPTS: readonly PendingDataScript[] = [
  {
    script: "scripts/migration/0071-declare-sandbox.ts",
    opens: "upgrade",
    // The manifests `0071` rewrites (`SANDBOX_DECLARATION`), malformed ones included.
    pending: (database) =>
      count(
        database,
        sql`SELECT ((SELECT count(*) FROM packages p
            WHERE ${SANDBOX_DECLARATION.undeclared("p.draft_manifest")})
          + (SELECT count(*) FROM package_versions v JOIN packages p ON p.id = v.package_id
            WHERE ${SANDBOX_DECLARATION.undeclared("v.manifest")}))::int AS pending`,
      ),
    consequence:
      "Stored agents do not declare `@appstrate/sandbox`: an agent written before this release " +
      "relies on its terminal and file tools (`bash`, `read`, `write`, `edit`, `grep`, `find`, " +
      "`ls`) and its workspace, which a run now has only when its agent declares that " +
      "integration. Until the script runs, such an agent runs without them.",
    removeWhen:
      "the upgrade floor reaches `v1.0.0-beta.77`: delete this entry, `SANDBOX_DECLARATION`, " +
      "the script, `scripts/test/0071-declare-sandbox.test.ts` and the `0071` section of " +
      "`scripts/migration/README.md`. Not before: no migration reads these manifests, so nothing " +
      "else refuses a database `0071` has not run on.",
  },
  {
    script: "scripts/migration/0074-unified-transcript.ts",
    opens: { migration: "0136" },
    // The conversations `0074` converts (`UNIFIED_TRANSCRIPT`).
    pending: (database) =>
      count(
        database,
        sql`SELECT count(*)::int AS pending FROM chat_sessions s
          WHERE ${UNIFIED_TRANSCRIPT.unconverted}`,
      ),
    consequence:
      "Conversations not converted to the transcript (migration 0136 " +
      "applied, `0074` not). Until it runs, a conversation stored before this release " +
      "opens empty, its next turn starts with no memory of it, and its read state points nowhere.",
    removeWhen:
      "the upgrade floor reaches `v1.0.0-beta.77`: delete this entry, `UNIFIED_TRANSCRIPT`, " +
      "scripts `0055`, `0061`, `0067`, `0072` and `0074` with their tests in `scripts/test` and " +
      "their sections of `scripts/migration/README.md`. In `packages/core` (a major version): " +
      "`readAppstrateToolPartMetadata`, `appstrateToolPartMetadataSchema`, " +
      "`AppstrateToolPartMetadata`, and the `isRecord` and `toolPresentationSchema` import only " +
      "they use (`src/chat-turn-metadata.ts`), with their cases in " +
      "`test/chat-turn-metadata.test.ts`. In `apps/api/test/helpers`: `seedRunLog`, " +
      "`RunLogInsert` and the `runLogs` import (`seed.ts`), `run_logs` and `chat_messages` " +
      "(`db.ts`). `run_logs` in `scripts/perf-evidence.sql`, and the retired columns in " +
      "`docs/CASING_CONVENTIONS.md`. In `packages/db/src/schema`: `chatMessages`, " +
      "`ChatMessageContent` (`chat.ts`) and `runLogs` (`runs.ts`). Add the drizzle migration that " +
      "refuses while `UNIFIED_TRANSCRIPT.unconverted` matches a conversation, naming `0074` from " +
      "the release tag `v1.0.0-beta.77`, then drops `chat_messages` and `run_logs`.",
  },
  {
    script: "scripts/migration/0075-retire-run-proxy-selection.ts",
    opens: "upgrade",
    // `RETIRED_RUN_PROXY_SELECTION`, each with `retiredProxyWhere`: what `0075` clears.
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
      "the upgrade floor reaches `v1.0.0-beta.77`: delete this entry, `RetiredProxyItem`, " +
      "`RETIRED_RUN_PROXY_SELECTION`, `retiredProxyWhere`, `RETIRED_PROXY_PERMISSIONS`, the script " +
      "and `scripts/test/0075-retire-run-proxy-selection.test.ts`. In `packages/db/src`: the " +
      "`org_proxies` entry of `ENCRYPTED_COLUMNS` (`encrypted-columns.ts`) and the RETIRED " +
      "declarations `orgProxies`, `organizations.defaultProxyId`, `packageSettingsColumns.proxyId`, " +
      "`runs.proxyLabel` and `schedules.proxyIdOverride`. `proxyId` and its comment in " +
      "`StoredOrgField` (`apps/api/src/services/package-settings.ts`). In " +
      "`apps/api/test/unit/scripts-rekey-encrypted-columns.test.ts`, the `org_proxies` row and its " +
      "`OLD.proxy` value; the cases that update it move to another `ENCRYPTED_COLUMNS` column. Add " +
      "the drizzle migration the `0075` section of `scripts/migration/README.md` gives, then delete " +
      "that section.",
  },
  {
    script: "scripts/migration/0076-provision-personal-spaces.ts",
    opens: "upgrade",
    // The members `0076` provisions (`MISSING_PERSONAL_SPACE`).
    pending: (database) =>
      count(
        database,
        sql`SELECT count(*)::int AS pending FROM org_members m
          WHERE ${MISSING_PERSONAL_SPACE}`,
      ),
    consequence:
      "Members have no personal space: they joined before a membership came with one and never " +
      "listed their spaces since. This release creates it with the membership only, so such a " +
      "member would keep none: no private place to work, and no destination for what is theirs.",
    removeWhen:
      "the upgrade floor reaches `v1.0.0-beta.78`: delete this entry, `MISSING_PERSONAL_SPACE`, " +
      "the script, `scripts/test/0076-provision-personal-spaces.test.ts` and the `0076` section of " +
      "`scripts/migration/README.md`. Not before: no migration reads these rows, so nothing else " +
      "refuses a database `0076` has not run on.",
  },
  {
    script: "scripts/migration/0078-chat-conversations-to-runs.ts",
    opens: { migration: "0151" },
    pending: (database) =>
      count(
        database,
        sql`SELECT count(*)::int AS pending FROM chat_sessions s
          JOIN spaces sp ON sp.org_id = s.org_id AND sp.owner_user_id = s.user_id
          WHERE ${CONVERSION_AWAITED} AND ${TURNS_NOT_RUNS}`,
      ),
    consequence:
      "Chat conversations whose messages are not runs of their author's assistant (migration 0151 " +
      "applied, `0078` not). The model would still read them, but the first message sent in one would " +
      "leave the earlier ones out of `0078` for good: they would never become runs.",
    removeWhen:
      "the upgrade floor reaches the release that ships `0078`: delete this entry, " +
      "`TURNS_NOT_RUNS`, `CONVERSION_AWAITED`, the script, `scripts/test/0078-chat-conversations-to-runs.test.ts` and the " +
      "`0078` section of `scripts/migration/README.md`. Add the drizzle migration that deletes the " +
      "conversations still holding a `trn_` turn without a run whose author has no personal space, " +
      "then drops " +
      "`chat_sessions.active_stream_id`, `turn_choices` and `skill_status`.",
  },
  {
    script: "scripts/migration/0079-direct-call-out-of-drafts.ts",
    opens: "upgrade",
    // The drafts `0079` rewrites (`DIRECT_CALL_SELECTION`).
    pending: (database) =>
      count(
        database,
        sql`SELECT count(*)::int AS pending FROM packages p WHERE ${DIRECT_CALL_SELECTION.drafts}`,
      ),
    consequence:
      "Agent drafts select `call_integration_tool`, which `@appstrate/platform` does not offer an " +
      "agent. Their runs go without it, and every save of such a draft is refused until the name " +
      "is taken out of it.",
    removeWhen:
      "the upgrade floor reaches the release that ships `0079`: delete this entry, " +
      "`DIRECT_CALL_SELECTION`, the script, `scripts/test/0079-direct-call-out-of-drafts.test.ts` " +
      "and the `0079` section of `scripts/migration/README.md`.",
  },
  {
    script: "scripts/migration/0080-retire-api-integrations.ts",
    opens: "upgrade",
    // The system packages `0080` deletes (`RETIRED_API_INTEGRATIONS`).
    pending: (database) =>
      count(
        database,
        sql`SELECT count(*)::int AS pending FROM packages WHERE org_id IS NULL AND id IN (${sql.join(
          RETIRED_API_INTEGRATIONS.map((id) => sql`${id}`),
          sql`, `,
        )})`,
      ),
    consequence:
      "Integrations this release no longer ships (`RETIRED_API_INTEGRATIONS`) are still in the " +
      "database. The agents that use one cannot run, since the platform has lost its definition, " +
      "and every organization still sees it in its catalogue.",
    removeWhen:
      "the upgrade floor reaches the release that ships `0080`: delete this entry, " +
      "`RETIRED_API_INTEGRATIONS`, the script, " +
      "`scripts/test/0080-retire-api-integrations.test.ts` and the `0080` section of " +
      "`scripts/migration/README.md`.",
  },
  {
    script: "scripts/migration/0081-assistant-message.ts",
    opens: { migration: "0156" },
    pending: (database) =>
      count(
        database,
        sql`SELECT CASE WHEN ${ASSISTANT_MESSAGE.awaited} THEN ${ASSISTANT_MESSAGE.left}
          ELSE 0 END AS pending`,
      ),
    consequence:
      "Assistants still take what they are told outside the chat as a parameter named `message`, " +
      "and their schedules and runs hold it there. It is now a parameter like any other: such an " +
      "assistant is sent no message, and a run of it shows none.",
    removeWhen:
      "the upgrade floor reaches the release that ships `0081`: delete this entry, " +
      "`ASSISTANT_MESSAGE` and the predicates it is made of, the script, " +
      "`scripts/test/0081-assistant-message.test.ts` and the `0081` section of " +
      "`scripts/migration/README.md`.",
  },
];

function opensLabel(opens: PendingDataScript["opens"]): string {
  return opens === "upgrade" ? "on upgrading to this release" : `after drizzle ${opens.migration}`;
}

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
      `- ${entry.script} (${opensLabel(entry.opens)}): ${pending} pending. ` +
        `${entry.consequence} To clear it: ${commandFor(entry.script, embeddedDataDir)}.`,
    );
  });
  if (lines.length === 0) return;

  throw new Error(
    `Pending one-off data script(s):\n${lines.join("\n")}\n` +
      "Refusing to boot until each script above has run: run them, then restart.",
  );
}
