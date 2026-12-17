// SPDX-License-Identifier: Apache-2.0

import { sql as drizzleSql } from "drizzle-orm";
import type { Db } from "./client.ts";
import type { TokenUsage } from "@appstrate/afps-shared/token-usage";
import type { PricingStatus } from "./pricing-status.ts";

/**
 * Wire payload for `run_metric` PG NOTIFY broadcasts.
 *
 * Fired application-side (not from a trigger) after persisting an
 * `appstrate.metric` event so the running cumulative cost can be
 * computed from the unified `llm_usage` ledger and bundled with the
 * notification — a trigger would only see one row at a time and
 * couldn't sum across the run.
 *
 * Snake-case keys mirror the existing `run_update` / `run_log_insert`
 * channels so the realtime subscriber's snake-to-camel mapper handles
 * all three identically.
 */
export interface RunMetricNotifyPayload {
  /** The run id (matches `subscriber.filter.runId`). */
  run_id: string;
  /** Owning org (cross-tenant isolation gate). */
  org_id: string;
  /** Owning space (cross-space isolation gate). */
  space_id: string;
  /**
   * The run's actor — the run-read gate on the SSE fan-out
   * (`services/realtime.ts`): a subscriber without `runs:read-all` receives a
   * metric frame only for the runs it launched. Exactly one of the two is set:
   * no live launch path writes a row with both NULL, and such a row reaches
   * `runs:read-all` subscribers alone.
   */
  user_id: string | null;
  end_user_id: string | null;
  /** Agent id, used by the per-agent runs SSE stream filter. */
  package_id: string;
  /** Cumulative token usage as last reported by the runner. */
  token_usage: TokenUsage | null;
  /** Running aggregate of `llm_usage.cost_usd` for this run, in USD. */
  cost_so_far: number;
  /**
   * Pricing provenance of {@link cost_so_far}, over the SAME ledger rows. Rides
   * along because the number alone is ambiguous: without it a RUNNING run on a
   * model nothing could price streams a confident `$0.0000` until it
   * terminates, and only then flips to "unpriced" from the cached
   * `runs.cost_pricing_status`. NULL when no row of the run carries a status.
   */
  cost_pricing_status: PricingStatus | null;
}

/**
 * Broadcast a metric update on the `run_metric` PG NOTIFY channel.
 *
 * Fire-and-forget: errors are intentionally surfaced to the caller so
 * the ingestion path can log + drop them — a missing notification must
 * never fail the persistence write that came before it.
 *
 * The payload is JSON-encoded inline; postgres truncates NOTIFY
 * payloads at 8 KB but ours is bounded by the four `token_usage`
 * integers (plus at most `MAX_TOKEN_USAGE_TIERS` five-number tier bands), a
 * float and a one-word status, well under that ceiling.
 */
export async function notifyRunMetric(db: Db, payload: RunMetricNotifyPayload): Promise<void> {
  await db.execute(drizzleSql`SELECT pg_notify('run_metric', ${JSON.stringify(payload)})`);
}

/**
 * Who a table's change frames reach: the user named by `column` on each row, and only on the rows
 * whose `where.column` equals `where.equals` (a polymorphic recipient). A row outside that filter,
 * or whose column is NULL, reaches nobody and is dropped from the frame.
 *
 * With `via`, `column` is not read on the row itself but on the row of `via.table` whose
 * `via.key` equals the row's id column (an aspect table whose audience is its parent's owner).
 * When that parent row no longer exists (cascade-deleted with it) the frame reaches nobody: the
 * parent's own frame covers it.
 */
interface ResourceAudience {
  column: string;
  where?: { column: string; equals: string };
  via?: { table: string; key: string };
}

/**
 * How one table maps onto a change-feed resource (`resource_change`, the `RESOURCE_TYPES` of
 * `@appstrate/shared-types`; this package cannot import that one, the API validates the value).
 *
 * - `row`: the table IS the resource, `idColumn` its id; an operation on a row is that operation
 *   on the resource. `ignoredOnUpdate` lists the columns whose change alone is not a change of
 *   the resource (bookkeeping): an UPDATE leaving every other column as it was emits nothing.
 * - `aspect`: the table describes an aspect of the resource whose id is `idColumn`; any of its
 *   operations is an `UPDATE` of that resource.
 *
 * Every registered table carries `org_id`. Without `audience` a frame would reach every member of
 * that org (the capability stays, no registered table uses it: a frame names a resource, and one
 * the members cannot read must not leak its id); with one, only the users it names.
 */
type ResourceTable =
  | {
      type: string;
      idColumn: string;
      kind: "row";
      audience?: ResourceAudience;
      ignoredOnUpdate?: readonly string[];
    }
  | { type: string; idColumn: string; kind: "aspect"; audience?: ResourceAudience };

/**
 * The tables whose committed writes the change feed announces, by table name. One statement
 * trigger per event (INSERT / UPDATE / DELETE: each exposes different transition tables) runs
 * the one function `notify_resource_change`, which reads this entry from its arguments.
 */
export const RESOURCE_TABLES = {
  integration_connections: {
    type: "connection",
    idColumn: "id",
    kind: "row",
    // A connection's id reaches its owner alone: an org-mate cannot read a private connection over
    // HTTP, so its id must not reach them over the feed. An end-user's connection (`user_id` NULL)
    // reaches no dashboard user.
    audience: { column: "user_id" },
    // The token-refresh write-back and the refresh sweep's bookkeeping: a refresh that leaves the
    // connection usable as it was changes nothing a reader shows. `needs_reconnection*` is NOT
    // here: a refresh that kills the credential is a change.
    ignoredOnUpdate: [
      "credentials_encrypted",
      "expires_at",
      "refresh_failure_count",
      "refresh_checked_at",
      "updated_at",
    ],
  },
  integration_connection_shares: {
    type: "connection",
    idColumn: "connection_id",
    kind: "aspect",
    // The owner of the connection the share belongs to.
    audience: { column: "user_id", via: { table: "integration_connections", key: "id" } },
  },
  notifications: {
    type: "notification",
    idColumn: "id",
    kind: "row",
    // An end-user's notification (`recipient_type = 'end_user'`) reaches no dashboard user.
    audience: { column: "recipient_id", where: { column: "recipient_type", equals: "user" } },
  },
} as const satisfies Record<string, ResourceTable>;

const TRIGGER_EVENTS = ["insert", "update", "delete"] as const;
type TriggerEvent = (typeof TRIGGER_EVENTS)[number];

/** A statement trigger `createNotifyTriggers` installs, named `${table}_${channel}_${event}`. */
interface NotifyTrigger {
  table: string;
  name: string;
  event: TriggerEvent;
}

function statementTriggers(
  channel: string,
  table: string,
  events: readonly TriggerEvent[] = TRIGGER_EVENTS,
): NotifyTrigger[] {
  return events.map((event) => ({ table, name: `${table}_${channel}_${event}`, event }));
}

/** The membership triggers `createNotifyTriggers` installs on `org_members` (see `notify_membership_change`). */
export const MEMBERSHIP_TRIGGERS = statementTriggers("membership_change", "org_members");

/**
 * How one table's writes can move a member's grants in an organization (`authz_change`: the
 * organization streams of the users named end). `org_members` is not here: `membership_change` covers it.
 *
 * - `org`: the column holding the row's org id, or `{ viaSpace }` the column naming the space
 *   whose org it is (a row whose space is already gone is dropped: the space's own frame covers it).
 * - `user`: the column naming the one user the row concerns; `null`, or a NULL on the row, is
 *   every member of the org.
 * - `watched`: the columns whose change moves a grant; an UPDATE leaving them as they were emits nothing.
 * - `events`: the statements that can move one; every statement when absent.
 */
interface AuthzTable {
  org: string | { viaSpace: string };
  user: string | null;
  watched: readonly string[];
  events?: readonly TriggerEvent[];
}

/** The tables whose committed writes the `authz_change` channel announces, by table name. */
const AUTHZ_TABLES = {
  space_members: {
    org: { viaSpace: "space_id" },
    user: "user_id",
    watched: ["space_id", "user_id", "preset_role", "custom_role_id"],
  },
  // A personal space concerns its owner alone; a team space (owner NULL) every member.
  spaces: {
    org: "org_id",
    user: "owner_user_id",
    watched: ["org_id", "owner_user_id", "visibility", "default_role"],
  },
  // Creating a bundle moves nobody, and deleting one still held is refused (RESTRICT).
  space_roles: { org: "org_id", user: null, watched: ["permissions"], events: ["update"] },
  // The org's personal-space default role.
  organizations: {
    org: "id",
    user: null,
    watched: ["personal_space_preset_role", "personal_space_role_id"],
    events: ["update"],
  },
} as const satisfies Record<string, AuthzTable>;

/** The statement triggers `createNotifyTriggers` installs for {@link AUTHZ_TABLES}. */
export function authzChangeTriggers(): NotifyTrigger[] {
  return (Object.entries(AUTHZ_TABLES) as [string, AuthzTable][]).flatMap(([table, entry]) =>
    statementTriggers("authz_change", table, entry.events),
  );
}

/** The trigger arguments `notify_authz_change` reads (TG_ARGV), as SQL string literals. */
function authzTriggerArgs(entry: AuthzTable): string {
  return sqlLiterals([
    typeof entry.org === "string" ? sqlName(entry.org) : "",
    typeof entry.org === "string" ? "" : sqlName(entry.org.viaSpace),
    entry.user ? sqlName(entry.user) : "",
    entry.watched.map(sqlName).join(","),
  ]);
}

/**
 * The credentials a realtime stream can be opened with (`credential_revoked`: the streams opened
 * with the ids announced end): table → the credential kind the API names (`StreamCredential`).
 * Deleting a row revokes it (Better Auth deletes a session on sign-out and on every revocation),
 * and so does setting `api_keys.revoked_at` ({@link API_KEY_REVOKE_TRIGGER}).
 */
const CREDENTIAL_TABLES = { session: "session", api_keys: "api_key" } as const;

/** The DELETE statement triggers `createNotifyTriggers` installs for {@link CREDENTIAL_TABLES}. */
export function credentialRevokedTriggers(): NotifyTrigger[] {
  return Object.keys(CREDENTIAL_TABLES).flatMap((table) =>
    statementTriggers("credential_revoked", table, ["delete"]),
  );
}

/**
 * The revocation of an API key, a row trigger: `validateApiKey` updates `last_used_at` on every
 * API-key request, and a statement trigger would run for each of them; with a column list and a
 * WHEN clause such an UPDATE never enters PL/pgSQL. Postgres refuses transition tables on a
 * trigger with a column list, hence row level.
 */
export const API_KEY_REVOKE_TRIGGER = {
  table: "api_keys",
  name: "api_keys_credential_revoked_revoke",
} as const;

/** The statement triggers `createNotifyTriggers` installs for {@link RESOURCE_TABLES}. */
export function resourceChangeTriggers(): NotifyTrigger[] {
  return Object.keys(RESOURCE_TABLES).flatMap((table) =>
    statementTriggers("resource_change", table),
  );
}

const SQL_NAME = /^[a-z_][a-z0-9_]*$/;

/** A registry name, checked before it is spliced into DDL. */
function sqlName(name: string): string {
  if (!SQL_NAME.test(name))
    throw new Error(`notify: invalid SQL name in a trigger registry: ${name}`);
  return name;
}

/** Trigger arguments (TG_ARGV) as SQL string literals. */
function sqlLiterals(args: readonly string[]): string {
  return args.map((arg) => `'${arg.replaceAll("'", "''")}'`).join(", ");
}

/** The trigger arguments `notify_resource_change` reads (TG_ARGV), as SQL string literals. */
function resourceTriggerArgs(entry: ResourceTable): string {
  return sqlLiterals([
    entry.type,
    sqlName(entry.idColumn),
    entry.kind,
    entry.audience ? sqlName(entry.audience.column) : "",
    entry.audience?.where ? sqlName(entry.audience.where.column) : "",
    entry.audience?.where?.equals ?? "",
    entry.kind === "row" ? (entry.ignoredOnUpdate ?? []).map(sqlName).join(",") : "",
    entry.audience?.via ? sqlName(entry.audience.via.table) : "",
    entry.audience?.via ? sqlName(entry.audience.via.key) : "",
  ]);
}

/**
 * Install the NOTIFY trigger functions and triggers: runs, run_logs, transcript_entries
 * (`transcript_entry_insert`), integration_connections
 * (`connection_update`), the change-feed tables of {@link RESOURCE_TABLES}, `org_members`
 * (`membership_change`), the grant tables of {@link AUTHZ_TABLES} (`authz_change`) and the
 * credential tables of {@link CREDENTIAL_TABLES} (`credential_revoked`).
 * Safe to call multiple times (uses CREATE OR REPLACE).
 */
export async function createNotifyTriggers(db: Db): Promise<void> {
  // Byte budget for one free-form value inside a NOTIFY payload.
  //
  // `pg_notify` raises above 8 000 BYTES; `left()` counts CHARACTERS, so a cap
  // written with it bounds nothing — 2 000 emoji are 8 000 bytes. And the raw
  // byte length is not the spend either: the value is interpolated into JSON,
  // where a control character becomes a six-byte `\u0001`. So measure what the
  // value actually costs — its JSON encoding — and scale the character count
  // down by the bytes-per-character that measurement reveals.
  //
  // The loop is strictly decreasing (the ratio is < 1 whenever it runs) and
  // therefore terminates; in practice one or two passes.
  await db.execute(drizzleSql`
    CREATE OR REPLACE FUNCTION notify_text_budget(_value text, _max_bytes int)
    RETURNS text AS $$
    DECLARE
      _bytes int;
    BEGIN
      IF _value IS NULL THEN
        RETURN NULL;
      END IF;
      LOOP
        _bytes := octet_length(to_json(_value)::text);
        EXIT WHEN _bytes <= _max_bytes OR _value = '';
        _value := left(_value, ((length(_value)::bigint * _max_bytes) / _bytes)::int);
      END LOOP;
      RETURN _value;
    END;
    $$ LANGUAGE plpgsql STABLE
  `);

  // Trigger function for run changes
  await db.execute(drizzleSql`
    CREATE OR REPLACE FUNCTION notify_run_change()
    RETURNS TRIGGER AS $$
    BEGIN
      PERFORM pg_notify('run_update', json_build_object(
        'operation', TG_OP,
        'id', NEW.id,
        'package_id', NEW.package_id,
        'status', NEW.status,
        'user_id', NEW.user_id,
        'end_user_id', NEW.end_user_id,
        'org_id', NEW.org_id,
        'space_id', NEW.space_id,
        'schedule_id', NEW.schedule_id,
        -- Bound the error text: the whole NOTIFY payload must stay under
        -- Postgres' 8 000-BYTE limit, else pg_notify raises and aborts the
        -- finalize transaction — orphaning the run in 'running'. 2 000 bytes
        -- is ample for a surfaced error message; the full text lives in
        -- run_logs. Every other value here is an id, an enum or a timestamp.
        'error', notify_text_budget(NEW.error, 2000),
        -- The classified model failure (the run's model_error); its sentence is
        -- bounded like error above, the rest is an enum and an integer.
        'model_error', CASE WHEN NEW.model_error_category IS NULL THEN NULL ELSE json_build_object(
          'category', NEW.model_error_category,
          'status', NEW.model_error_status,
          'message', notify_text_budget(NEW.model_error_message, 1000)
        ) END,
        'started_at', to_char(NEW.started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'completed_at', to_char(NEW.completed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'duration', NEW.duration
      )::text);
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql
  `);

  // Trigger function for run log inserts
  await db.execute(drizzleSql`
    CREATE OR REPLACE FUNCTION notify_run_log_insert()
    RETURNS TRIGGER AS $$
    DECLARE
      _space_id text;
      _user_id text;
      _end_user_id text;
    BEGIN
      -- The run actor rides along with its space: the SSE fan-out gates each
      -- log frame on runs:read-all OR ownership, and run_logs itself carries
      -- no actor column to decide that from.
      SELECT space_id, user_id, end_user_id
        INTO _space_id, _user_id, _end_user_id
        FROM runs WHERE id = NEW.run_id;
      PERFORM pg_notify('run_log_insert', json_build_object(
        'id', NEW.id,
        'run_id', NEW.run_id,
        'org_id', NEW.org_id,
        'space_id', _space_id,
        'user_id', _user_id,
        'end_user_id', _end_user_id,
        -- Payload budget: pg_notify raises above 8 000 BYTES, and it raises
        -- INSIDE this trigger, so an over-long frame aborts the run_logs INSERT
        -- rather than merely losing a frame. Every free-form column is bounded
        -- in bytes: message carries agent output, and type / event are
        -- open-ended by design (modules invent their own progress kinds).
        -- 100 + 400 + 2 000 plus the 5 000-byte data cap, the fixed keys, the
        -- ids, the two actor columns and the timestamp stay under the ceiling.
        'type', notify_text_budget(NEW.type, 100),
        'level', NEW.level,
        'event', notify_text_budget(NEW.event, 400),
        'message', notify_text_budget(NEW.message, 2000),
        'data', CASE
          WHEN NEW.data IS NULL THEN NULL
          WHEN octet_length(NEW.data::text) <= 5000 THEN NEW.data
          ELSE '"[payload too large]"'::jsonb
        END,
        'created_at', to_char(NEW.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      )::text);
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql
  `);

  // Trigger function for transcript entry inserts. Ids only: an entry can be far over the
  // 8 000-byte NOTIFY ceiling, so a subscriber reads the row by id. The audience rides along
  // because transcript_entries carries no actor column: a run's space and actor, or a
  // conversation's author and origin space.
  await db.execute(drizzleSql`
    CREATE OR REPLACE FUNCTION notify_transcript_entry_insert()
    RETURNS TRIGGER AS $$
    DECLARE
      _space_id text;
      _user_id text;
      _end_user_id text;
    BEGIN
      IF NEW.run_id IS NOT NULL THEN
        SELECT space_id, user_id, end_user_id
          INTO _space_id, _user_id, _end_user_id
          FROM runs WHERE id = NEW.run_id;
      ELSE
        SELECT space_id, user_id
          INTO _space_id, _user_id
          FROM chat_sessions WHERE id = NEW.chat_session_id;
      END IF;
      PERFORM pg_notify('transcript_entry_insert', json_build_object(
        'id', NEW.id,
        'org_id', NEW.org_id,
        'run_id', NEW.run_id,
        'chat_session_id', NEW.chat_session_id,
        'turn_id', notify_text_budget(NEW.turn_id, 200),
        'kind', NEW.kind,
        'space_id', _space_id,
        'user_id', _user_id,
        'end_user_id', _end_user_id,
        'created_at', to_char(NEW.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      )::text);
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql
  `);

  // Create triggers idempotently. Use DO blocks with explicit existence
  // checks instead of DROP TRIGGER IF EXISTS to avoid NOTICE logs on first
  // boot (when the triggers don't exist yet).
  //
  // The runs trigger is SPLIT in two — INSERT (unconditional) and UPDATE
  // (guarded by a WHEN clause) — because a trigger declared for INSERT cannot
  // reference OLD in its WHEN condition; Postgres rejects such a combined
  // trigger at CREATE time.
  //
  // Why the UPDATE guard exists: the run-event ingestion CAS
  // (`persistEventAndAdvance`) UPDATEs `runs` once PER INGESTED EVENT, setting
  // only `last_event_sequence` + `last_heartbeat_at`. Neither appears in the
  // NOTIFY payload, so every one of those writes broadcast a payload BYTE-FOR-
  // BYTE identical to the previous one, to every SSE subscriber in the org.
  // The 30 s runner heartbeat has the same shape.
  //
  // The WHEN condition below lists EXACTLY the columns `notify_run_change`
  // interpolates into the payload, compared with `IS DISTINCT FROM` so a
  // NULL↔value transition counts as a change. An UPDATE is therefore
  // suppressed only when the notification it would emit is identical to the
  // one the previous write already delivered — the fan-out is unchanged for
  // every payload-visible transition (status, error, timestamps, duration,
  // ownership, scheduling). `error` is compared in full even though the
  // payload truncates it to 2 000 bytes: comparing the untruncated value can
  // only make the guard fire MORE often, never less.
  //
  // Columns deliberately NOT in the list (a write touching only these no
  // longer notifies `run_update`): `last_event_sequence`, `last_heartbeat_at`,
  // `cost`, `token_usage`, `result`, `checkpoint`, `artifacts`,
  // `sink_closed_at`. None of them is readable from a `run_update` frame —
  // live cost/usage reach the UI on the dedicated `run_metric` channel, and
  // the terminal values ride the finalize UPDATE, which also writes `status`
  // + `completed_at` and therefore still fires.
  await db.execute(drizzleSql`
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'runs_notify_trigger') THEN
        DROP TRIGGER runs_notify_trigger ON runs;
      END IF;
      IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'runs_notify_insert_trigger') THEN
        DROP TRIGGER runs_notify_insert_trigger ON runs;
      END IF;
      IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'runs_notify_update_trigger') THEN
        DROP TRIGGER runs_notify_update_trigger ON runs;
      END IF;
      CREATE TRIGGER runs_notify_insert_trigger
        AFTER INSERT ON runs
        FOR EACH ROW EXECUTE FUNCTION notify_run_change();
      CREATE TRIGGER runs_notify_update_trigger
        AFTER UPDATE ON runs
        FOR EACH ROW
        WHEN (
          OLD.id IS DISTINCT FROM NEW.id
          OR OLD.package_id IS DISTINCT FROM NEW.package_id
          OR OLD.status IS DISTINCT FROM NEW.status
          OR OLD.user_id IS DISTINCT FROM NEW.user_id
          OR OLD.end_user_id IS DISTINCT FROM NEW.end_user_id
          OR OLD.org_id IS DISTINCT FROM NEW.org_id
          OR OLD.space_id IS DISTINCT FROM NEW.space_id
          OR OLD.schedule_id IS DISTINCT FROM NEW.schedule_id
          OR OLD.error IS DISTINCT FROM NEW.error
          OR OLD.started_at IS DISTINCT FROM NEW.started_at
          OR OLD.completed_at IS DISTINCT FROM NEW.completed_at
          OR OLD.duration IS DISTINCT FROM NEW.duration
        )
        EXECUTE FUNCTION notify_run_change();
    END $$;
  `);

  await db.execute(drizzleSql`
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'run_logs_notify_trigger') THEN
        DROP TRIGGER run_logs_notify_trigger ON run_logs;
      END IF;
      CREATE TRIGGER run_logs_notify_trigger
        AFTER INSERT ON run_logs
        FOR EACH ROW EXECUTE FUNCTION notify_run_log_insert();
    END $$;
  `);

  await db.execute(drizzleSql`
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'transcript_entries_notify_trigger') THEN
        DROP TRIGGER transcript_entries_notify_trigger ON transcript_entries;
      END IF;
      CREATE TRIGGER transcript_entries_notify_trigger
        AFTER INSERT ON transcript_entries
        FOR EACH ROW EXECUTE FUNCTION notify_transcript_entry_insert();
    END $$;
  `);

  // ────────────────────────────────────────────────────────────────────
  // integration_connections — drives live updates of the "Reconnection
  // required" badge across every consumer (connectors page, agent picker,
  // integration detail, status cards). Without this, the badge only
  // refreshes on window-focus refetch and stays stale across tabs.
  //
  // Tenant scope: `org_id` always, `space_id` NULL for an org-scoped
  // connection, which reaches every space of its org.
  //
  // DELETE branch carries the OLD row's identifiers so the frontend can
  // invalidate the right cache; `needs_reconnection` is NULL on delete
  // and the listener only uses the integration id + actor.
  // ────────────────────────────────────────────────────────────────────
  await db.execute(drizzleSql`
    CREATE OR REPLACE FUNCTION notify_integration_connection_change()
    RETURNS TRIGGER AS $$
    BEGIN
      -- NEW is null on DELETE, OLD is null on INSERT — branch instead of
      -- COALESCE'ing whole row records (Postgres can't compare composite
      -- types to null via COALESCE in plpgsql reliably).
      IF (TG_OP = 'DELETE') THEN
        PERFORM pg_notify('connection_update', json_build_object(
          'operation', TG_OP,
          'id', OLD.id,
          'integration_package_id', OLD.integration_package_id,
          'auth_key', OLD.auth_key,
          'user_id', OLD.user_id,
          'end_user_id', OLD.end_user_id,
          'org_id', OLD.org_id,
          'space_id', OLD.space_id,
          'needs_reconnection', NULL,
          'deleted', TRUE
        )::text);
        RETURN OLD;
      ELSE
        PERFORM pg_notify('connection_update', json_build_object(
          'operation', TG_OP,
          'id', NEW.id,
          'integration_package_id', NEW.integration_package_id,
          'auth_key', NEW.auth_key,
          'user_id', NEW.user_id,
          'end_user_id', NEW.end_user_id,
          'org_id', NEW.org_id,
          'space_id', NEW.space_id,
          'needs_reconnection', NEW.needs_reconnection,
          'deleted', FALSE
        )::text);
        RETURN NEW;
      END IF;
    END;
    $$ LANGUAGE plpgsql
  `);

  await db.execute(drizzleSql`
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'integration_connections_notify_trigger') THEN
        DROP TRIGGER integration_connections_notify_trigger ON integration_connections;
      END IF;
      CREATE TRIGGER integration_connections_notify_trigger
        AFTER INSERT OR UPDATE OR DELETE ON integration_connections
        FOR EACH ROW EXECUTE FUNCTION notify_integration_connection_change();
    END $$;
  `);

  // ────────────────────────────────────────────────────────────────────
  // resource_change — the change feed (`GET /api/realtime/changes`). One
  // generic statement-level function for every table of RESOURCE_TABLES:
  // it announces WHICH resources a committed statement touched, never their
  // state (readers re-read through the API, whose RBAC decides what they
  // see). pg_notify is delivered at commit, so a rolled-back write announces
  // nothing and the frames of one transaction arrive in commit order.
  //
  // Arguments (TG_ARGV, written by `resourceTriggerArgs` from the registry):
  //   0 resource type   1 id column   2 kind (`row` | `aspect`)
  //   3 audience column ('' = every member of the org)
  //   4 audience filter column, 5 the value it must equal ('' = no filter)
  //   6 comma-separated columns ignored on UPDATE (`row` kind only)
  //   7, 8 audience via: table and key column whose row (key = the frame row's id) holds the
  //        audience column ('' = the audience column is read on the row itself)
  //
  // Rows are read generically (`to_jsonb(row) ->> col`) from the statement's
  // transition tables, whose names (`new_rows` / `old_rows`) every trigger
  // declares; only the one its event exposes is read. An UPDATE of a `row`
  // table pairs old and new rows by id and keeps only those that differ once
  // the ignored columns are removed: a statement touching nothing but
  // bookkeeping emits nothing.
  //
  // One payload per org (and per recipient on an audience table, so a frame
  // never names a resource addressed to someone else; a row whose recipient
  // resolves to nobody is dropped). Payload budget:
  // pg_notify raises above 8 000 BYTES — inside the writer's statement. `ids`
  // turns into NULL ("re-read the type") past 100 ids or 6 000 bytes; the
  // rest is a type, an operation, an org id and at most one user id.
  // ────────────────────────────────────────────────────────────────────
  await db.execute(drizzleSql`
    CREATE OR REPLACE FUNCTION notify_resource_change()
    RETURNS TRIGGER AS $$
    DECLARE
      _type text := TG_ARGV[0];
      _id_col text := TG_ARGV[1];
      _kind text := TG_ARGV[2];
      _aud_col text := NULLIF(TG_ARGV[3], '');
      _aud_where_col text := NULLIF(TG_ARGV[4], '');
      _aud_where_val text := TG_ARGV[5];
      _ignored text[] := COALESCE(string_to_array(NULLIF(TG_ARGV[6], ''), ','), '{}');
      _via_table text := NULLIF(TG_ARGV[7], '');
      _via_key text := NULLIF(TG_ARGV[8], '');
      _aud_expr text;
      -- TG_OP, the vocabulary of every other change channel (run_update, connection_update).
      _operation text := CASE WHEN TG_ARGV[2] = 'aspect' THEN 'UPDATE' ELSE TG_OP END;
      _source text;
      _frame record;
      _ids json;
    BEGIN
      _aud_expr := CASE
        WHEN _aud_col IS NULL THEN 'NULL::text'
        WHEN _via_table IS NULL THEN 'r ->> $3'
        ELSE format(
          '(SELECT to_jsonb(v) ->> $3 FROM %I v WHERE v.%I::text = r ->> $1 LIMIT 1)',
          _via_table, _via_key)
      END;
      _source := CASE
        WHEN TG_OP = 'INSERT' THEN 'SELECT to_jsonb(t) AS r FROM new_rows t'
        WHEN TG_OP = 'DELETE' THEN 'SELECT to_jsonb(t) AS r FROM old_rows t'
        -- An aspect has no identity of its own to pair rows by: both sides count.
        WHEN _kind = 'aspect' THEN
          'SELECT to_jsonb(t) AS r FROM new_rows t UNION ALL SELECT to_jsonb(t) FROM old_rows t'
        ELSE
          'SELECT n.r FROM (SELECT to_jsonb(t) AS r FROM new_rows t) n '
          || 'LEFT JOIN (SELECT to_jsonb(t) AS r FROM old_rows t) o ON o.r ->> $1 = n.r ->> $1 '
          || 'WHERE o.r IS NULL OR (o.r - $2) IS DISTINCT FROM (n.r - $2)'
      END;
      FOR _frame IN EXECUTE format(
        'SELECT org_id, aud AS user_id, array_agg(DISTINCT id) AS ids FROM ('
        || 'SELECT r, r ->> ''org_id'' AS org_id, r ->> $1 AS id, %s AS aud FROM (%s) src(r)'
        || ') x '
        || 'WHERE org_id IS NOT NULL AND id IS NOT NULL '
        || 'AND ($3 IS NULL OR aud IS NOT NULL) '
        || 'AND ($4 IS NULL OR r ->> $4 = $5) '
        || 'GROUP BY 1, 2',
        _aud_expr, _source)
        USING _id_col, _ignored, _aud_col, _aud_where_col, _aud_where_val
      LOOP
        _ids := CASE WHEN cardinality(_frame.ids) > 100 THEN NULL ELSE to_json(_frame.ids) END;
        IF _ids IS NOT NULL AND octet_length(_ids::text) > 6000 THEN
          _ids := NULL;
        END IF;
        PERFORM pg_notify('resource_change', json_build_object(
          'type', _type,
          'operation', _operation,
          'org_id', _frame.org_id,
          'ids', _ids,
          'user_ids', CASE WHEN _frame.user_id IS NULL THEN NULL
                           ELSE json_build_array(_frame.user_id) END
        )::text);
      END LOOP;
      RETURN NULL;
    END;
    $$ LANGUAGE plpgsql
  `);

  // ────────────────────────────────────────────────────────────────────
  // membership_change — org membership gained, lost or re-roled, so open change-feed streams
  // follow it and organization streams end (services/realtime.ts). Statement-level on
  // `org_members`; one payload per affected (user, org) pair. An UPDATE announces the pairs it
  // removed, the pairs it added and the pairs whose role it changed. pg_notify is delivered at
  // commit, in commit order with the `resource_change` frames of later writes.
  // ────────────────────────────────────────────────────────────────────
  await db.execute(drizzleSql`
    CREATE OR REPLACE FUNCTION notify_membership_change()
    RETURNS TRIGGER AS $$
    DECLARE
      _row record;
      _query text;
    BEGIN
      _query := CASE TG_OP
        WHEN 'INSERT' THEN 'SELECT org_id, user_id, ''added'' AS op FROM new_rows'
        WHEN 'DELETE' THEN 'SELECT org_id, user_id, ''removed'' AS op FROM old_rows'
        ELSE
          'SELECT org_id, user_id, ''removed'' AS op FROM ('
          || 'SELECT org_id, user_id FROM old_rows EXCEPT SELECT org_id, user_id FROM new_rows) o '
          || 'UNION ALL SELECT org_id, user_id, ''added'' FROM ('
          || 'SELECT org_id, user_id FROM new_rows EXCEPT SELECT org_id, user_id FROM old_rows) n '
          || 'UNION ALL SELECT n.org_id, n.user_id, ''role_changed'' FROM new_rows n '
          || 'JOIN old_rows o ON o.org_id = n.org_id AND o.user_id = n.user_id '
          || 'WHERE o.role IS DISTINCT FROM n.role'
      END;
      FOR _row IN EXECUTE _query LOOP
        PERFORM pg_notify('membership_change', json_build_object(
          'user_id', _row.user_id,
          'org_id', _row.org_id,
          'op', _row.op
        )::text);
      END LOOP;
      RETURN NULL;
    END;
    $$ LANGUAGE plpgsql
  `);

  await installStatementTriggers(db, "notify_membership_change", MEMBERSHIP_TRIGGERS);

  // ────────────────────────────────────────────────────────────────────
  // authz_change — whose grants a statement on an AUTHZ_TABLES table may have moved, never how.
  // TG_ARGV (`authzTriggerArgs`): org column ('' = through the space column), space column, user
  // column ('' = every member), watched columns. An UPDATE keeps the (org, user, watched)
  // projections that differ between old and new rows (a symmetric difference: no key needed).
  // One payload per org; `user_ids` NULL (every member) when a row names no user or past 100
  // users, which keeps it far below pg_notify's 8 kB.
  // ────────────────────────────────────────────────────────────────────
  await db.execute(drizzleSql`
    CREATE OR REPLACE FUNCTION notify_authz_change()
    RETURNS TRIGGER AS $$
    DECLARE
      _org_col text := NULLIF(TG_ARGV[0], '');
      _space_col text := NULLIF(TG_ARGV[1], '');
      _user_col text := NULLIF(TG_ARGV[2], '');
      _watched text[] := string_to_array(TG_ARGV[3], ',');
      _project text;
      _source text;
      _frame record;
    BEGIN
      _project := 'SELECT jsonb_build_object(''org'', '
        || CASE WHEN _org_col IS NOT NULL THEN 'r ->> $2'
                ELSE '(SELECT s.org_id::text FROM spaces s WHERE s.id = r ->> $3)' END
        || ', ''user'', '
        || CASE WHEN _user_col IS NOT NULL THEN 'r ->> $4' ELSE 'NULL::text' END
        || ') || (SELECT jsonb_object_agg(k, r -> k) FROM unnest($1) k) AS p '
        || 'FROM (SELECT to_jsonb(t) AS r FROM %I t) x';
      _source := CASE TG_OP
        WHEN 'INSERT' THEN format(_project, 'new_rows')
        WHEN 'DELETE' THEN format(_project, 'old_rows')
        ELSE '(' || format(_project, 'new_rows') || ' EXCEPT ' || format(_project, 'old_rows')
          || ') UNION (' || format(_project, 'old_rows') || ' EXCEPT '
          || format(_project, 'new_rows') || ')'
      END;
      FOR _frame IN EXECUTE
        'SELECT p ->> ''org'' AS org_id, '
        || 'CASE WHEN bool_or(p ->> ''user'' IS NULL) THEN NULL '
        || 'ELSE array_agg(DISTINCT p ->> ''user'') END AS user_ids '
        || 'FROM (' || _source || ') d WHERE p ->> ''org'' IS NOT NULL GROUP BY 1'
        USING _watched, _org_col, _space_col, _user_col
      LOOP
        PERFORM pg_notify('authz_change', json_build_object(
          'org_id', _frame.org_id,
          'user_ids', CASE WHEN _frame.user_ids IS NULL OR cardinality(_frame.user_ids) > 100
                           THEN NULL ELSE to_json(_frame.user_ids) END
        )::text);
      END LOOP;
      RETURN NULL;
    END;
    $$ LANGUAGE plpgsql
  `);

  // ────────────────────────────────────────────────────────────────────
  // credential_revoked — a session or an API key stopped authenticating, so the realtime streams
  // opened with it end (services/realtime.ts). A DELETE is announced by a statement trigger (one
  // payload per 100 ids, far below pg_notify's 8 kB), an API key's revocation by a row trigger, one
  // payload per row ({@link API_KEY_REVOKE_TRIGGER}). TG_ARGV[0]: the credential kind.
  // ────────────────────────────────────────────────────────────────────
  await db.execute(drizzleSql`
    CREATE OR REPLACE FUNCTION notify_credential_revoked()
    RETURNS TRIGGER AS $$
    DECLARE
      _frame record;
    BEGIN
      FOR _frame IN
        SELECT array_agg(id) AS ids FROM (
          SELECT t.id::text AS id, (row_number() OVER () - 1) / 100 AS chunk FROM old_rows t
        ) c GROUP BY chunk
      LOOP
        PERFORM pg_notify('credential_revoked', json_build_object(
          'kind', TG_ARGV[0],
          'ids', to_json(_frame.ids)
        )::text);
      END LOOP;
      RETURN NULL;
    END;
    $$ LANGUAGE plpgsql
  `);

  await db.execute(drizzleSql`
    CREATE OR REPLACE FUNCTION notify_credential_revoked_row()
    RETURNS TRIGGER AS $$
    BEGIN
      PERFORM pg_notify('credential_revoked', json_build_object(
        'kind', 'api_key',
        'ids', json_build_array(NEW.id::text)
      )::text);
      RETURN NULL;
    END;
    $$ LANGUAGE plpgsql
  `);

  await installStatementTriggers(
    db,
    "notify_credential_revoked",
    credentialRevokedTriggers(),
    (table) => sqlLiterals([CREDENTIAL_TABLES[table as keyof typeof CREDENTIAL_TABLES]]),
  );
  await db.execute(drizzleSql`DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'api_keys'::regclass AND tgname = 'api_keys_credential_revoked_revoke') THEN
        DROP TRIGGER api_keys_credential_revoked_revoke ON api_keys;
      END IF;
      CREATE TRIGGER api_keys_credential_revoked_revoke
        AFTER UPDATE OF revoked_at ON api_keys
        FOR EACH ROW WHEN (OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL)
        EXECUTE FUNCTION notify_credential_revoked_row();
    END $$`);
  await installStatementTriggers(db, "notify_resource_change", resourceChangeTriggers(), (table) =>
    resourceTriggerArgs(RESOURCE_TABLES[table as keyof typeof RESOURCE_TABLES]),
  );
  await installStatementTriggers(db, "notify_authz_change", authzChangeTriggers(), (table) =>
    authzTriggerArgs(AUTHZ_TABLES[table as keyof typeof AUTHZ_TABLES]),
  );
}

const TRANSITION_TABLES = {
  insert: "REFERENCING NEW TABLE AS new_rows",
  update: "REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows",
  delete: "REFERENCING OLD TABLE AS old_rows",
} as const;

/** (Re)create `triggers`, each running `fn(args(table))` once per statement: one `DO` block per table. */
async function installStatementTriggers(
  db: Db,
  fn: string,
  triggers: readonly NotifyTrigger[],
  args: (table: string) => string = () => "",
): Promise<void> {
  for (const table of new Set(triggers.map((trigger) => trigger.table))) {
    const statements = triggers
      .filter((trigger) => trigger.table === table)
      .map(
        ({ name, event }) => `
      IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = '${sqlName(table)}'::regclass AND tgname = '${name}') THEN
        DROP TRIGGER ${name} ON ${table};
      END IF;
      CREATE TRIGGER ${name}
        AFTER ${event.toUpperCase()} ON ${table}
        ${TRANSITION_TABLES[event]}
        FOR EACH STATEMENT EXECUTE FUNCTION ${fn}(${args(table)});`,
      )
      .join("\n");
    await db.execute(drizzleSql.raw(`DO $$ BEGIN${statements}\n    END $$;`));
  }
}
