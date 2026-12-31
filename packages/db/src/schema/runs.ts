// SPDX-License-Identifier: Apache-2.0

import {
  pgTable,
  text,
  timestamp,
  boolean,
  integer,
  jsonb,
  serial,
  bigserial,
  uuid,
  index,
  uniqueIndex,
  doublePrecision,
  check,
  foreignKey,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import type { TokenUsage } from "@appstrate/afps-shared/token-usage";
import type { RecordedMessage, ReportedMessage } from "@appstrate/core/agent-message";
import type { ClientTool } from "@appstrate/core/client-tools";
import type { ResolvedConnectionMap, RunIntegrationUnbound } from "@appstrate/core/integration";
import type { ModelCost } from "@appstrate/core/module";
import type { ModelGenerationSettings } from "@appstrate/core/model-generation";
import type { ModelErrorCategory } from "@appstrate/core/model-error";
import type { PricingStatus } from "../pricing-status.ts";
import {
  runStatusEnum,
  llmUsageSourceEnum,
  runOriginEnum,
  credentialSourceEnum,
  inferenceRouteEnum,
  scheduleDisabledReasonEnum,
  RUN_SIZES,
} from "./enums.ts";
import { activeRunStatusValues } from "@appstrate/core/run-status";
import { SANDBOX_EGRESS_MODES } from "@appstrate/core/sandbox-egress";
import { user } from "./auth.ts";
import { spaces, endUsers } from "./spaces.ts";
import { apiKeys, organizations, modelProviderCredentials } from "./organizations.ts";
import { packages } from "./packages.ts";
import { chatSessions, type ChatSkillStatusEntry } from "./chat.ts";

/**
 * Closed shape of the `runs.result` terminal payload written by
 * `finalizeRun` (enforced at the write boundary by `runResultSchema` in
 * `apps/api/src/lib/jsonb-schemas.ts`). `$type<>` only — TS-level, no
 * migration. Deliberately a type ALIAS (not an interface) so it keeps the
 * implicit index signature and stays assignable to the
 * `Record<string, unknown>` consumers downstream (log payloads, hook
 * `extra` bags, …).
 */
export type RunResultPayload = {
  /** Structured output emitted via the `output` tool (schema-validated). */
  output?: unknown;
};

/**
 * What bounds a run that acts on the platform as the person who launched it, on top of that
 * person's live rights: it only narrows them.
 */
export type RunPlatformCeiling = {
  /** `null`: no cut below the person's live rights. */
  permissions: string[] | null;
  /** `null`: every space the person acts in at call time, one created during the run included. */
  spaceIds: string[] | null;
  /** The conversation at the origin of the run, which records the spaces the run acts in. */
  chatSessionId: string | null;
  /** The role preview it was launched under: its raw `X-View-As`, validated again at each use. */
  viewAs?: string;
};

/** What a chat message was sent with besides its text (`runs.message_choices`); absent: the default. */
export type RunMessageChoices = {
  /** The interface's language, as a two-letter subtag. */
  locale?: string;
  /** The person's, as an IANA name. */
  timeZone?: string;
  inlineRunsUseChatModel?: boolean;
  contextAllSpaces?: boolean;
  /** What the message did with each skill then pinned to its conversation. */
  pins?: Record<string, ChatSkillStatusEntry>;
};

/**
 * Terminal summary of the run's end-of-run `outputs/` sweep, persisted on
 * `runs.artifacts` (nullable jsonb). Written by the finalize of a run the platform
 * hosts; a remote runner reports none. `status` is `"partial"` exactly when
 * `failed` is non-empty; a `"partial"` artifacts summary is INDEPENDENT of the
 * run's terminal success/failure — a successful run can still have lost a
 * deliverable (upload abandoned after retries, or a file over the per-file cap).
 * NULL on a run that never swept (a remote run, a bootstrap failure). Snake_case on the wire, matching the DB column.
 */
export type RunArtifactsSummary = {
  status: "complete" | "partial";
  published: number;
  failed: Array<{ name: string; code: string }>;
};

/**
 * Pricing provenance of a recorded `cost_usd` — see {@link PricingStatus}. Both
 * the type and its literal tuple live in the import-free `../pricing-status.ts`
 * so the browser bundle can build the SSE Zod enum from the same source the
 * columns below are typed against; re-exported here because this is where the
 * two columns that carry it are declared.
 */
export type { PricingStatus };

/**
 * Snapshot of the per-1M-token USD rates a run was launched with, persisted on
 * `runs.model_cost` — `@appstrate/core`'s `ModelCost`, imported rather than
 * restated (this package already depends on core; see `auth.ts`).
 *
 * Column typing is a claim about intent, not a guarantee: the value is JSONB, so
 * the read path narrows it with `modelCostSchema` before classifying
 * (`appstrate-event-sink.ts:resolveRunnerPricingStatus`).
 */
export type RunModelCost = ModelCost;

export const runs = pgTable(
  "runs",
  {
    id: text("id").primaryKey(),
    // Source agent. NULL when the agent has been deleted — the run survives
    // for observability/billing thanks to the `agent_scope` / `agent_name`
    // / `version_label` / `model_label` snapshots stamped at INSERT below.
    // Switched from CASCADE to SET NULL in 0017_decouple_runs_from_packages.sql:
    // before that, deleting an agent wiped its run history (and the cascade
    // also surfaced the llm_usage CHECK violation that 0016 fixes). Keeping
    // a FK at all (instead of dropping it entirely and treating package_id
    // as a free-text snapshot) lets the global runs view LEFT JOIN packages
    // for the alive case and short-circuit on NULL for the deleted case.
    packageId: text("package_id").references(() => packages.id, {
      onDelete: "set null",
    }),
    userId: text("user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    endUserId: text("end_user_id").references(() => endUsers.id, {
      onDelete: "set null",
    }),
    spaceId: text("space_id")
      .notNull()
      .references(() => spaces.id, { onDelete: "cascade" }),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    status: runStatusEnum("status").notNull().default("pending"),
    input: jsonb("input"),
    result: jsonb("result").$type<RunResultPayload>(),
    // Terminal summary of the end-of-run `outputs/` sweep (files-hardening):
    // how many deliverables the run published and which were LOST. NULL
    // until finalize writes it, and NULL for a run that reported none. A `status: "partial"` value coexists with a
    // successful run — it does NOT change `runs.status`. Written online-safe as
    // a plain nullable ADD COLUMN (no default backfill).
    artifacts: jsonb("artifacts").$type<RunArtifactsSummary>(),
    checkpoint: jsonb("checkpoint"),
    // `error` stores the human-readable `RunError.message`, verbatim: the run
    // surface is a debugging surface. What a READER branches on is the three
    // `model_error_*` columns below, never this text.
    error: text("error"),
    // A run that failed on a model call (the runner's `adapter_error`), read
    // once at finalize by `describeModelFailure` (`@appstrate/core/model-error`):
    // its class, the provider's HTTP status and the provider's own sentence,
    // each when the failure text carried one. NULL on every other run, and on
    // runs finalized before these columns existed (nothing was recorded).
    modelErrorCategory: text("model_error_category").$type<ModelErrorCategory>(),
    modelErrorStatus: integer("model_error_status"),
    modelErrorMessage: text("model_error_message"),
    // The persisted usage follows the snake_case wire validated by
    // @appstrate/core/token-usage. A field rename needs a data migration and
    // a coordinated protocol change for deployed runners.
    tokenUsage: jsonb("token_usage").$type<TokenUsage>(),
    startedAt: timestamp("started_at", { withTimezone: true }).defaultNow().notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    duration: integer("duration"),
    scheduleId: text("schedule_id").references(() => schedules.id, {
      onDelete: "set null",
    }),
    // Version vocabulary across the pipeline: the REQUESTED selector
    // (exact version / dist-tag / semver range / "draft") is persisted as
    // `version_ref` here and on the wire, and travels the service layer as
    // `versionSpec` (the PackageCatalog.resolve() parameter). The RESOLVED
    // concrete version stamped on the run is `versionLabel` everywhere.
    versionLabel: text("version_label"),
    versionRef: text("version_ref").default("draft").notNull(),
    /** RETIRED — nothing writes it; the follow-up release drops it with its values. */
    proxyLabel: text("proxy_label"),
    modelLabel: text("model_label"),
    // Whose credential the run's inference spends; NULL when no model was resolved.
    modelSource: credentialSourceEnum("model_source"),
    // The model the run launched with — a system model id or an `org_models.id`,
    // the same pointer as `packages.model_id`. The platform LLM proxy serves a
    // run's own inference from it, never from a model the request names. NULL
    // on a remote-origin run, which resolves no platform model.
    modelId: text("model_id"),
    // Who serves the run's inference, decided at launch. NULL = no route
    // recorded (a remote-origin run resolves no platform model): the runner's
    // ledger row is kept and the proxy's run entry refuses the run.
    inferenceRoute: inferenceRouteEnum("inference_route"),
    // Effective generation settings frozen at kickoff for reproducibility.
    generationConfig: jsonb("generation_config").$type<ModelGenerationSettings>(),
    // Raw invocation layer (manual run or schedule), before agent defaults.
    generationConfigOverride: jsonb("generation_config_override").$type<ModelGenerationSettings>(),
    // Snapshot of the per-1M-token rates the run was LAUNCHED with — the exact
    // rates the run's ledger row is priced from, never the cost the runner
    // reports. NULL = no pricing was available at kickoff (catalog miss with no
    // `org_models.cost` override, or a remote-origin run that resolved no
    // platform model at all).
    modelCost: jsonb("model_cost").$type<RunModelCost>(),
    cost: doublePrecision("cost"),
    // Terminal cache of the run-level pricing provenance, written exactly where
    // `cost` is (finalize) and computed over the SAME ledger rows: the WORST of
    // the run's `llm_usage.pricing_status` values (any `unpriced` ⟹ unpriced,
    // else any `partial` ⟹ partial, else `priced`). A run may mix per-call proxy
    // rows and one cumulative runner row, and a `$0.0000` that is really "we
    // don't know" must not be rendered as a confident zero. NULL when no row of
    // the run carries a status — including every run finalized before this
    // column existed.
    costPricingStatus: text("cost_pricing_status").$type<PricingStatus>(),
    // The tool calls the run's assistant messages carry, 0 at creation, added to in the write that
    // claims each event (`persistEventAndAdvance`). NULL = not recorded (a run created before the
    // column existed), and stays NULL.
    toolCallCount: integer("tool_call_count"),
    runNumber: integer("run_number"),
    // Per-run integration connection overrides — the explicit choice of the
    // caller, or of the schedule that fired it, at run kickoff (e.g. "for this
    // run, use my Gmail-Boulot AND my Gmail-Perso"). Shape: { "@scope/integration": ["<connection_id>", ...] }.
    // Under an admin pin or an enforced org default the set that layer imposes
    // is a floor, bound whole: the override only adds to it (`[]` adds
    // nothing), where the admin pin allows additions; elsewhere an id outside
    // the floor is `override_outranked`. Resolution snapshot lives in
    // resolvedConnections below. Flat (no per-authKey nesting): the
    // chosen connections carry their own authKey.
    connectionOverrides: jsonb("connection_overrides").$type<Record<string, string[]>>(),
    // Snapshot of the resolver output at run start — which connections were
    // actually bound per integration, plus the resolver layer that bound them
    // (`ConnectionResolutionSource` in `@appstrate/core/integration`).
    // Audit trail: a run's identity in the upstream provider logs maps
    // back through this column even after pins/connections are mutated.
    // Read back through `resolvedConnectionMapSchema` (the `$type` is an assertion).
    resolvedConnections: jsonb("resolved_connections").$type<ResolvedConnectionMap>(),
    // Why the run started without each `[]` integration of that snapshot, without candidate
    // detail. NULL = not recorded. Read back through `runIntegrationsUnboundSchema`.
    integrationsUnbound: jsonb("integrations_unbound").$type<RunIntegrationUnbound[]>(),
    // Snapshot of the integration manifest VERSION resolved per declared
    // integration at run kickoff. Shape:
    // { "@scope/integration": { version: "1.4.2" | null, source: "version" | "draft" | "system" } }.
    // Frozen here so every manifest read for THIS run — the kickoff spawn
    // spec AND the long-lived runtime credential/MITM-refresh path — resolves
    // the same version, never re-deriving against a catalog that may gain a
    // newer published version mid-run. `version: null` for `draft`/`system`
    // sources (no `package_versions` row). The sibling of `resolvedConnections`
    // for the manifest-version axis; absent integrations fall back to draft.
    resolvedIntegrationVersions: jsonb("resolved_integration_versions").$type<
      Record<string, { version: string | null; source: "version" | "draft" | "system" }>
    >(),
    apiKeyId: text("api_key_id").references(() => apiKeys.id, {
      onDelete: "set null",
    }),
    // What launched the run through the platform: a chat conversation's tool call, or a run's
    // call to the Appstrate MCP server. Filled at creation from the server-side context of the
    // in-process dispatch (`dispatchOrigin`, apps/api), never from a request a client writes;
    // a launch from REST, the CLI or an external MCP client leaves all three NULL. Both origins
    // only on a run a chat message launched, itself a root (CHECK below). The tool call id is written
    // only beside an origin and outlives it: the origin FKs SET NULL on delete, which a CHECK pairing
    // the two would refuse.
    originChatSessionId: text("origin_chat_session_id"),
    originRunId: text("origin_run_id"),
    originToolCallId: text("origin_tool_call_id"),
    // The conversation that launched the run is not told its end yet: true from the creation of a
    // run it launched, false in the transaction that stores what tells it (module-chat).
    chatEndOwed: boolean("chat_end_owed").notNull().default(false),
    // Set: this run is a message of that chat conversation, private to its author and deleted with it.
    // What it changes for a reader or a count: `services/chat-messages/is-chat-message.ts` (apps/api).
    messageSessionId: text("message_session_id"),
    messageChoices: jsonb("message_choices").$type<RunMessageChoices>(),
    // The agent was its owner's personal assistant when this run was launched.
    ofAssistant: boolean("of_assistant").notNull().default(false),
    // The root of the run tree this run belongs to: set only on a run launched by the platform's
    // native `start_run` tool (its parent is `origin_run_id`), NULL on every other run, a tree's
    // root included. Every read of a whole tree goes by it: the cap on living descendants,
    // `readSubRuns`, the `root_run_id` filter of the run lists, `conversationRunIds`.
    rootRunId: text("root_run_id"),
    // The finished run this one continues (`previous_response_id`): its loop starts from the whole
    // context of that run's chain. NULL on a first turn, and once the run it names is deleted.
    previousRunId: text("previous_run_id"),
    // The run that opened the exchange, on every run that continues another, forks included. No FK:
    // it outlives that run, so a chain that lost a run (this set, `previous_run_id` NULL) is told
    // from a first turn (both NULL). The exchange of any run is this, or its own id.
    exchangeId: text("exchange_id"),
    // The top-level fields of `input` that the person gave from the dashboard, a value other than the
    // one each had without them: they read them back whatever their role. Never one that the author,
    // the space, a schedule or the run they replayed filled in.
    // NULL = not recorded: any other caller, or a run created before the column.
    authoredFields: text("authored_fields").array(),
    // What was said to the agent at the launch, as sent, with the files that came with it. NULL: no
    // message, or a message of the assistant's chat, whose words are its transcript entry.
    message: jsonb("message").$type<RecordedMessage>(),
    // The person the run acts for wrote `message` from the dashboard: they read it back whatever their
    // role. False for the message of an application, a schedule or an agent. NULL without a message.
    messageAuthored: boolean("message_authored"),
    // The earlier exchange that the calling application keeps itself, as it reported it. NULL: none.
    reportedHistory: jsonb("reported_history").$type<ReportedMessage[]>(),
    // The `appfile://` addresses of the files the caller of an inline run gave it for context, beside
    // its message and its input (`context_files`). NULL: none.
    contextFiles: jsonb("context_files").$type<string[]>(),
    // The tools the calling application declared at launch and executes itself, as it sent them.
    // NULL when it declared none and answered no call of the run before: `rerun_from` can replay it.
    clientTools: jsonb("client_tools").$type<ClientTool[]>(),
    // The run holds Appstrate's own tools, under this ceiling, decided once at its launch
    // (`platformCeilingFor`, apps/api). NULL: it does not hold them.
    platformCeiling: jsonb("platform_ceiling").$type<RunPlatformCeiling>(),
    metadata: jsonb("metadata").$type<Record<string, unknown>>(),
    // Per-run dependency version overrides. Shape:
    // { "@scope/skill": "draft" | "<semver|dist-tag>" }. Run-scoped escape
    // hatch out of the published-only resolution: `"draft"` pulls that
    // dependency's mutable working copy (skill edit loop), any other value
    // replaces the manifest pin for that dependency. Persisted as the audit
    // trail so a run that consumed draft bytes is never mistaken for a
    // reproducible one. Null when the run resolved the manifest pins verbatim.
    dependencyOverrides: jsonb("dependency_overrides").$type<Record<string, string>>(),
    // Snapshot of the agent's @scope/name at run creation time. Survives
    // package rename, delete, or inline-run compaction (where manifest is
    // NULLed). Read by global /api/runs view and UI to display agent name
    // without relying on `packages.manifest.name`.
    agentScope: text("agent_scope"),
    agentName: text("agent_name"),
    // Event ingestion. The runs row is the sink lifecycle tracker of every run.
    //
    // `run_origin` says where the run's loop executes: `platform`, in the platform
    // process, which hands its events to the ingestion directly; `remote`, on the
    // caller's host, which posts them to POST /api/runs/:id/events over HMAC-signed
    // HTTP. Only the second needs a credential and its expiry.
    runOrigin: runOriginEnum("run_origin").notNull().default("platform"),
    // Remote runs: AES-256-GCM ciphertext of the 32-byte run secret (via
    // @appstrate/connect encryption). Returned once in the run-creation response, then lives
    // encrypted at rest for the event-ingestion middleware to decrypt and
    // verify HMAC signatures against.
    sinkSecretEncrypted: text("sink_secret_encrypted"),
    // Remote runs: hard cap after which /events rejects.
    sinkExpiresAt: timestamp("sink_expires_at", { withTimezone: true }),
    // Set on finalize (terminal event, /finalize POST, explicit revocation).
    // Presence means the sink is closed; subsequent events reject with 410.
    sinkClosedAt: timestamp("sink_closed_at", { withTimezone: true }),
    // Highest successfully persisted sequence number; drives the ordering
    // buffer fast-path (CAS update on sequence = last_event_sequence + 1).
    lastEventSequence: integer("last_event_sequence").notNull().default(0),
    // Liveness marker — bumped on every event, every heartbeat and every
    // /sink/extend. The stall watchdog sweeps active runs whose `last_heartbeat_at`
    // slipped past the threshold and routes them through `finalizeRun` as
    // `failed` (same convergence point as natural termination and
    // the platform's own finalize — identical for platform + remote runners).
    lastHeartbeatAt: timestamp("last_heartbeat_at", { withTimezone: true }).defaultNow().notNull(),
    // Startup-phase ceiling — the wall-clock instant past which a run that
    // has STILL not posted its first event is declared failed to provision.
    // Set at creation (`RUN_BOOT_DEADLINE_SECONDS`).
    //
    // Split rationale (mirrors Kubernetes `startupProbe` vs `livenessProbe`):
    // a loop the platform hosts beats for itself from the moment it waits for
    // a run slot (`startRunHeartbeat`, services/run-heartbeat.ts), through its
    // sandbox start, before any event exists — a heartbeat that would
    // otherwise let a wedged start keep a run alive forever; this column is
    // the ceiling on that phase. After the first event the ordinary
    // `last_heartbeat_at` stall rule owns liveness and this column is inert.
    bootDeadlineAt: timestamp("boot_deadline_at", { withTimezone: true }),
    // CLI-provided execution environment metadata (os, cli version, git sha,
    // ...). Capped at 16 KiB by the route Zod schema.
    contextSnapshot: jsonb("context_snapshot").$type<Record<string, unknown>>(),
    // Human-friendly label for the runner that triggered this run — CLI host
    // name (`os.hostname()`), GitHub Action workflow descriptor, or any other
    // string the caller supplies via `X-Appstrate-Runner-Name` (cap 120 chars,
    // resolved at INSERT time and never updated). Fallback resolution at
    // INSERT time: explicit header → CLI device name from
    // `cli_refresh_tokens.device_name` (joined via the JWT's `cli_family_id`
    // claim) → null. Denormalized so a run keeps its label even after the CLI
    // session is revoked or the device is renamed.
    runnerName: text("runner_name"),
    // Open-set classifier driving icon selection in the UI. Known values
    // emitted by first-party runners: `cli`, `github-action`. The column
    // is intentionally `text` (not pgEnum) so third-party runners can
    // declare their own kind via `X-Appstrate-Runner-Kind` without a DB
    // migration; the format is enforced at the auth/header boundary by
    // `lib/runner-context.ts` (lowercase ASCII, 1–32 chars, kebab/digits/
    // letters only). Unknown kinds render with the generic "remote" badge
    // in the dashboard. Stamped at INSERT alongside `runner_name` and
    // never updated.
    runnerKind: text("runner_kind"),
    /**
     * The `model_provider_credentials` row this run is allowed to fetch
     * tokens for (`resolveRunOAuthToken` in `apps/api`'s
     * `services/model-providers/token-resolver.ts`). Snapshotted at run
     * creation time. Stamped for every platform-origin run whose
     * non-aliased model resolves to a DB credential, OAuth or API key. Null
     * for aliased models, remote-origin runs and scheduler synthesis
     * pre-resolution.
     *
     * Defense-in-depth: without this binding, a leaked run token could be
     * used to enumerate ALL OAuth credentials of the run's org. With it,
     * the resolver rejects any credentialId not pinned at run start.
     */
    modelCredentialId: uuid("model_credential_id").references(() => modelProviderCredentials.id, {
      onDelete: "set null",
    }),
    /** The connection's label as it read at launch, stamped with `model_credential_id`; NULL = not recorded. */
    modelConnectionLabel: text("model_connection_label"),
    /**
     * The workload size the run's plan was sized to at launch: the effective size after the
     * organization ceiling, not the one a settings level named. NULL = not recorded (a run
     * created before the column existed).
     */
    runSize: text("run_size", { enum: RUN_SIZES }),
    /** `SANDBOX_EGRESS` at launch; NULL = no sandbox runner requested a network, or not recorded. */
    sandboxEgress: text("sandbox_egress", { enum: SANDBOX_EGRESS_MODES }),
    /**
     * The member whose own credential pays this run's inference: set iff
     * `model_source = 'user'`, stamped at launch, the one fact every later
     * door compares against. No FK: it outlives the member and the credential.
     * NULL = no member pays (an organization or platform credential does), or
     * the run records no model source at all.
     */
    payerUserId: text("payer_user_id"),
  },
  (table) => [
    index("idx_runs_status").on(table.status),
    index("idx_runs_user_id").on(table.userId),
    index("idx_runs_end_user_id").on(table.endUserId),
    // Per-agent run history (the hottest list path): WHERE package_id = ?
    // ORDER BY started_at DESC. Also serves getLastRun / getRecentRuns /
    // nextRunNumber. A backward scan satisfies the DESC
    // sort, so a plain composite suffices.
    index("idx_runs_package_started").on(table.packageId, table.startedAt),
    // schedule_id is LEFT JOINed on every enriched run list and the FK
    // SET NULL on schedule delete scans runs by it — partial index keeps it
    // tiny (most runs are ad-hoc, schedule_id NULL).
    index("idx_runs_schedule_id")
      .on(table.scheduleId)
      .where(sql`${table.scheduleId} IS NOT NULL`),
    // Space-scoped lookups (incl. the FK cascade on space delete) are
    // served by the leftmost prefix of idx_runs_space_status_started — no
    // separate single-column spaceId index needed.
    index("idx_runs_space_status_started").on(table.spaceId, table.status, table.startedAt),
    // Global runs list with NO status filter: WHERE space_id = ?
    // ORDER BY started_at DESC. The three-column index above needs a
    // status equality to serve the sort, so the unfiltered path keeps a
    // two-column twin. Without the messages, which these lists leave out: the
    // total is then counted without reading the column in each row.
    index("idx_runs_space_started")
      .on(table.spaceId, table.startedAt)
      .where(sql`${table.messageSessionId} IS NULL`),
    // MAX(run_number) per package (nextRunNumber) becomes a 1-row
    // backward index probe instead of an aggregate scan.
    index("idx_runs_package_run_number").on(table.packageId, table.runNumber),
    // FK cascade scans: api_keys / model_provider_credentials deletes
    // SET NULL on runs by these columns. Partial — most runs carry
    // neither, so the indexes stay tiny.
    index("idx_runs_api_key_id")
      .on(table.apiKeyId)
      .where(sql`${table.apiKeyId} IS NOT NULL`),
    index("idx_runs_model_credential_id")
      .on(table.modelCredentialId)
      .where(sql`${table.modelCredentialId} IS NOT NULL`),
    // « Which runs did this conversation / this run launch », newest first; also the FK
    // SET NULL scans. Partial: most runs have no origin.
    index("idx_runs_origin_chat_session_started")
      .on(table.originChatSessionId, table.startedAt)
      .where(sql`${table.originChatSessionId} IS NOT NULL`),
    // A conversation's messages in order; also the FK's cascade scan.
    index("idx_runs_message_session_started")
      .on(table.messageSessionId, table.startedAt)
      .where(sql`${table.messageSessionId} IS NOT NULL`),
    // The sweep of the ends owed to a conversation (`owedConversations`).
    index("idx_runs_chat_end_owed")
      .on(table.completedAt)
      .where(sql`${table.chatEndOwed} AND ${table.originChatSessionId} IS NOT NULL`),
    index("idx_runs_origin_run_started")
      .on(table.originRunId, table.startedAt)
      .where(sql`${table.originRunId} IS NOT NULL`),
    // A tree's runs: the living ones (the cap), or all of them (`readSubRuns`, the `root_run_id`
    // filter, `conversationRunIds`); also the FK SET NULL scans.
    index("idx_runs_root_run_status")
      .on(table.rootRunId, table.status)
      .where(sql`${table.rootRunId} IS NOT NULL`),
    // The runs that continue one, newest first (the `previous_response_id` filter of the run lists);
    // also the FK SET NULL scan.
    index("idx_runs_previous_run_started")
      .on(table.previousRunId, table.startedAt)
      .where(sql`${table.previousRunId} IS NOT NULL`),
    index("idx_runs_exchange_started")
      .on(table.exchangeId, table.startedAt)
      .where(sql`${table.exchangeId} IS NOT NULL`),
    index("idx_runs_org_id").on(table.orgId),
    // Referenced target of the composite tenant-integrity FK on
    // `llm_usage(run_id, org_id)` (CRIT-07): Postgres needs a unique index
    // covering exactly these columns for the FK to attach. Trivially valid —
    // `id` alone is the PK, so `(id, org_id)` can never collide.
    uniqueIndex("uq_runs_id_org_id").on(table.id, table.orgId),
    // The open sinks with a live secret (`encrypted-columns.ts`) — cheap partial index.
    index("idx_runs_sink_expires_at")
      .on(table.sinkExpiresAt)
      .where(sql`${table.sinkExpiresAt} IS NOT NULL AND ${table.sinkClosedAt} IS NULL`),
    // Stall-watchdog sweep: scans only active runs with an open sink, ordered by
    // liveness, so the range scan is bounded by the stall threshold. The status is
    // in the predicate because a run born terminal never closes its sink.
    index("idx_runs_stall_sweep")
      .on(table.lastHeartbeatAt)
      .where(
        sql`${table.sinkClosedAt} IS NULL AND ${table.status} IN (${sql.raw(activeRunStatusValues.map((status) => `'${status}'`).join(", "))})`,
      ),
    // Startup-deadline sweep — the second watchdog predicate. Narrower than
    // the stall index: only rows still in the pre-first-event boot window
    // can ever match, and that set is bounded by concurrent run starts.
    index("idx_runs_boot_deadline_sweep")
      .on(table.bootDeadlineAt)
      .where(
        sql`${table.bootDeadlineAt} IS NOT NULL AND ${table.sinkClosedAt} IS NULL AND ${table.lastEventSequence} = 0`,
      ),
    // Tenant-integrity FKs for what launched the run and the run it continues. The live migrations
    // use PostgreSQL's column-list form (`SET NULL (origin_run_id)`) so deleting the row named
    // detaches the run without trying to null the NOT-NULL org_id.
    // Drizzle cannot express that column list; see the analogous llm_usage FKs.
    foreignKey({
      name: "runs_origin_chat_session_id_org_id_fk",
      columns: [table.originChatSessionId, table.orgId],
      foreignColumns: [chatSessions.id, chatSessions.orgId],
    }).onDelete("set null"),
    foreignKey({
      name: "runs_message_session_id_org_id_fk",
      columns: [table.messageSessionId, table.orgId],
      foreignColumns: [chatSessions.id, chatSessions.orgId],
    }).onDelete("cascade"),
    foreignKey({
      name: "runs_origin_run_id_org_id_fk",
      columns: [table.originRunId, table.orgId],
      foreignColumns: [table.id, table.orgId],
    }).onDelete("set null"),
    foreignKey({
      name: "runs_root_run_id_org_id_fk",
      columns: [table.rootRunId, table.orgId],
      foreignColumns: [table.id, table.orgId],
    }).onDelete("set null"),
    foreignKey({
      name: "runs_previous_run_id_org_id_fk",
      columns: [table.previousRunId, table.orgId],
      foreignColumns: [table.id, table.orgId],
    }).onDelete("set null"),
    check("runs_at_most_one_actor", sql`NOT (user_id IS NOT NULL AND end_user_id IS NOT NULL)`),
    check(
      "runs_two_origins_is_root",
      sql`origin_run_id IS NULL OR origin_chat_session_id IS NULL OR root_run_id IS NULL`,
    ),
    check(
      "runs_choices_of_message",
      sql`message_choices IS NULL OR message_session_id IS NOT NULL`,
    ),
    // This one and the next are `NOT VALID` until a later migration validates them (0156): Drizzle
    // cannot express it.
    check(
      "runs_chat_message_not_copied",
      sql`message_session_id IS NULL OR (message IS NULL AND reported_history IS NULL AND context_files IS NULL)`,
    ),
    check("runs_message_authored_iff_message", sql`(message IS NULL) = (message_authored IS NULL)`),
    // Invariant: a sink that expires is one written over HTTP, so it has a secret to
    // verify signatures against. A platform run carries neither.
    check(
      "runs_open_sink_has_secret",
      sql`sink_expires_at IS NULL OR sink_secret_encrypted IS NOT NULL`,
    ),
    // Money floor. `runs.cost` is a denormalized cache of the run's slice of the
    // `llm_usage` ledger; a negative value is meaningless and would silently
    // subtract from any org-level aggregation built on it. The application
    // clamps, but the clamp is one code path away from being bypassed — the
    // column itself is where the invariant belongs. NULL (cost not yet known)
    // passes, per standard CHECK semantics. Added validated in migration 0029:
    // splitting it into `NOT VALID` + a later `VALIDATE` buys nothing here,
    // because the migrator applies the whole pending batch in ONE transaction
    // and holds ACCESS EXCLUSIVE until it commits either way. The scan is why a
    // pre-existing negative row aborts the deploy — see `docs/architecture/RUN_COST.md`.
    check("runs_cost_non_negative", sql`cost >= 0`),
    // The runner ledger row copies both columns, so the pair holds the rule
    // `llm_usage_payer_iff_user_source` states (compared as text, same reason).
    check(
      "runs_payer_iff_user_source",
      sql`(model_source::text IS NOT DISTINCT FROM 'user') = (payer_user_id IS NOT NULL)`,
    ),
    // Closed vocabulary for the terminal provenance cache. NULL-friendly by
    // standard CHECK semantics (`NULL IN (…)` is NULL, which passes), which is
    // exactly the intent: pre-feature rows carry no verdict at all.
    check(
      "runs_cost_pricing_status_valid",
      sql`cost_pricing_status IN ('priced', 'partial', 'unpriced')`,
    ),
    // The persisted model-failure vocabulary (`MODEL_ERROR_CATEGORIES`); the
    // status and sentence only ever qualify a classified failure.
    check(
      "runs_model_error_category_valid",
      sql`model_error_category IN ('credential_unavailable', 'rate_limited', 'upstream_unavailable', 'invalid_request', 'unknown')`,
    ),
    check(
      "runs_model_error_detail_has_category",
      sql`model_error_category IS NOT NULL OR (model_error_status IS NULL AND model_error_message IS NULL)`,
    ),
    check("runs_model_error_status_http", sql`model_error_status BETWEEN 100 AND 599`),
    // The proxy serves the run's pinned model, never one the request names.
    check("runs_proxy_route_has_model", sql`inference_route <> 'proxy' OR model_id IS NOT NULL`),
    check(
      "runs_run_size_valid",
      sql`run_size IS NULL OR run_size IN (${sql.raw(RUN_SIZES.map((v) => `'${v}'`).join(", "))})`,
    ),
    check(
      "runs_sandbox_egress_valid",
      sql`sandbox_egress IS NULL OR sandbox_egress IN (${sql.raw(SANDBOX_EGRESS_MODES.map((v) => `'${v}'`).join(", "))})`,
    ),
    // A remote runner brings its own model and credentials.
    check(
      "runs_remote_has_no_platform_model",
      sql`run_origin = 'platform' OR (model_source IS NULL AND model_id IS NULL AND inference_route IS NULL)`,
    ),
  ],
);

/**
 * A run's events as runs recorded them before the transcript (`transcript_entries`), kept one
 * release for the data script `scripts/migration/0074-unified-transcript.ts`, which empties it;
 * nothing else reads or writes it. The following release drops it.
 */
export const runLogs = pgTable(
  "run_logs",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    type: text("type").notNull().default("progress"),
    level: text("level").notNull().default("debug"),
    event: text("event"),
    message: text("message"),
    data: jsonb("data").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("idx_run_logs_lookup").on(table.runId, table.id),
    index("idx_run_logs_org_id").on(table.orgId),
    check("run_logs_level_valid", sql`level IN ('debug', 'info', 'warn', 'error')`),
  ],
);

/**
 * Unified agent persistence — one row per piece of cross-run state the agent
 * chooses to keep, regardless of its shape. The shape collapses two
 * orthogonal dimensions instead of an enum:
 *
 * - `key` — nullable string. When set, the row is upsert-by-key (single
 *   slot per `(package, space, actor, key)`); when null, the row is append-
 *   only. Today the only named slot is `'checkpoint'`; archive memories
 *   leave `key` null.
 * - `pinned` — when true, the row is rendered into the agent's system
 *   prompt on every run. When false, the row only surfaces if the agent
 *   calls `recall_memory`. Checkpoints are pinned by default; memories
 *   default to false.
 *
 * Actor columns mirror the `runs` convention: `actor_type ∈
 * {'user', 'end_user', 'shared'}`, `actor_id` NULL iff `actor_type='shared'`.
 */
export const packagePersistence = pgTable(
  "package_persistence",
  {
    id: serial("id").primaryKey(),
    packageId: text("package_id")
      .notNull()
      .references(() => packages.id, { onDelete: "cascade" }),
    spaceId: text("space_id")
      .notNull()
      .references(() => spaces.id, { onDelete: "cascade" }),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    key: text("key"),
    pinned: boolean("pinned").notNull().default(false),
    actorType: text("actor_type").notNull().$type<"user" | "end_user" | "shared">(),
    actorId: text("actor_id"),
    content: jsonb("content").notNull(),
    runId: text("run_id").references(() => runs.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // Upsert target for named slots. The partial WHERE keeps archive rows
    // (`key IS NULL`) out of the index entirely. COALESCE on actor_id is
    // load-bearing across PG and PGlite — see migration 0011 for context.
    uniqueIndex("pkp_key_unique")
      .on(
        table.packageId,
        table.spaceId,
        table.actorType,
        sql`(COALESCE(${table.actorId}, '__shared__'))`,
        table.key,
      )
      .where(sql`key IS NOT NULL`),
    // Primary read paths: getCheckpoint / listMemories / listPinned /
    // recall_memory all narrow on (package, space, actor) first.
    index("pkp_lookup").on(
      table.packageId,
      table.spaceId,
      table.actorType,
      table.actorId,
      table.key,
      table.pinned,
    ),
    index("pkp_org").on(table.orgId),
    // FK cascade scan: run delete SET NULLs package_persistence.run_id.
    // Partial — most rows have no run attribution.
    index("pkp_run_id")
      .on(table.runId)
      .where(sql`${table.runId} IS NOT NULL`),
    // FK cascade scan: space delete CASCADEs package_persistence.space_id
    // (migration 0055). Same gap `pkp_run_id` already closes for `run_id`, and
    // the same reason it cannot be served by anything above: `pkp_key_unique`
    // and `pkp_lookup` are package-LEADING, `pkp_org` is org-leading, and the
    // cascade's only qual is `space_id`. Postgres indexes the referenced side
    // of a foreign key, never the referencing side.
    //
    // NON-partial, unlike `pkp_run_id`: `space_id` is NOT NULL, so a predicate
    // would exclude nothing and only cost the planner the chance to use it.
    index("pkp_space").on(table.spaceId),
    check("pkp_actor_type_valid", sql`actor_type IN ('user', 'end_user', 'shared')`),
    check(
      "pkp_actor_id_shape",
      sql`(actor_type = 'shared' AND actor_id IS NULL) OR (actor_type <> 'shared' AND actor_id IS NOT NULL)`,
    ),
  ],
);

/**
 * Unified LLM cost ledger — one row per attributable upstream LLM call,
 * regardless of how it reached the provider. The `source` discriminator
 * separates two emitters:
 *
 *   - `proxy`  : `/api/llm-proxy/*` routes (remote/CLI runners). The
 *                route mints a `request_id` per upstream call — replays
 *                dedup on `request_id`.
 *   - `runner` : `appstrate.metric` events of the run loop, in process or
 *                posted by a remote runner. These
 *                events carry the run's monotonic `sequence`; dedup on
 *                `(run_id, source, sequence)`.
 *
 * `runs.cost` is the cached SUM of this table for that run. It is
 * refreshed on two paths: the throttled `run_metric` broadcaster
 * (during streaming, so a mid-run refresh sees the latest value) and
 * `finalizeRun` (terminal write). Both writers use a monotonic guard
 * (`UPDATE … WHERE cost IS NULL OR cost < new`) so the value never
 * regresses. This table remains the single source of truth — `runs.cost`
 * is only a cache of `SUM(llm_usage.cost_usd)`, and this table is the ONLY
 * ledger summed into it. A future metered credential provider must route its
 * cost rows through THIS table with a new `source` value rather than growing a
 * second ledger — that is what keeps `runs.cost` a single SUM.
 *
 * A call is attributable to exactly one principal: either an API key
 * (`api_key_id`) or a JWT-authenticated user (`user_id`). The `CHECK`
 * constraint enforces the XOR so accounting never double-counts.
 */
export const llmUsage = pgTable(
  "llm_usage",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    source: llmUsageSourceEnum("source").notNull(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    apiKeyId: text("api_key_id").references(() => apiKeys.id, {
      onDelete: "set null",
    }),
    userId: text("user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    // Run attribution — DETACH-ON-DELETE. An llm_usage row is an org-level
    // accounting fact billed AFTER the fact by a cursor consumer; it loses its
    // CONTEXT (the run) when that run is deleted, never its existence. Deleting
    // a run therefore NULLs this column, keeping the not-yet-billed row on the
    // org's ledger so a run delete cannot erase unswept spend. The former
    // `llm_usage_runner_has_run_id` CHECK forbade a NULL run_id on runner rows
    // (which forced this FK to cascade to satisfy it); that check is dropped by
    // migration 0028 precisely so a runner row can be detached. Org deletion
    // still cascades the whole ledger (org_id FK) — total-teardown is accepted.
    runId: text("run_id").references(() => runs.id, {
      onDelete: "set null",
    }),
    // Chat attribution — set on rows metered for a conversation; a message's rows name their run
    // too. Same detach semantics as run_id above: a ledger row survives its chat session's deletion
    // with chat_session_id NULLed, so a session delete cannot erase unswept spend. The context a row
    // is billed under is ONE, the conversation when it names one (`usageContextOf`, apps/api): a
    // total sums rows, never the runs' sums and the conversations' together.
    chatSessionId: text("chat_session_id").references(() => chatSessions.id, {
      onDelete: "set null",
    }),
    // Preset id the caller asked for (what the CLI / client picked from
    // the model catalog). Kept alongside `realModel` for audit. Required
    // for proxy rows, optional for runner rows (the runner may not know
    // the preset id; `runs.model_label` is the canonical display name).
    model: text("model"),
    // Upstream model id the proxy actually forwarded — resolved from the
    // preset via `loadModel()`. Optional on runner rows. SERVER-SIDE ONLY —
    // for an aliased model this is the hidden backing id; never serialize it
    // on any caller-facing surface (route, DTO, SSE, webhook) —
    // `listLlmUsage` deliberately never selects real_model/api. Same
    // for `api` below (backing protocol family).
    realModel: text("real_model"),
    // Protocol family: "openai-completions", "anthropic-messages", …
    // Optional on runner rows.
    api: text("api"),
    // Which credential set reached the upstream provider: platform-provided
    // ("system") or the org's own key/subscription ("org"). Nullable: every
    // new row is stamped, but rows predating this column stay NULL. Historical
    // run rows are backfilled from `runs.model_source`; chat / un-attributed
    // rows stay NULL (a downstream consumer treats NULL as non-attributable).
    credentialSource: credentialSourceEnum("credential_source"),
    // The credential that served the call, personal or organization. NULL on
    // platform-key calls and on rows predating this column. No FK: the ledger
    // is append-only and a credential can be deleted after the fact.
    credentialId: uuid("credential_id"),
    // The member whose own credential paid the call: set iff `credential_source
    // = 'user'`. No FK, same reason as `credentialId`. NULL = no member pays, or no source is recorded.
    payerUserId: text("payer_user_id"),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    cacheReadTokens: integer("cache_read_tokens"),
    cacheWriteTokens: integer("cache_write_tokens"),
    costUsd: doublePrecision("cost_usd").notNull().default(0),
    // Provenance of `cost_usd` — see {@link PricingStatus}. Stamped by the
    // single ledger writer from a REQUIRED field on `LlmUsageEntry`, so every
    // producer (proxy, chat, runner) has to decide rather than default into
    // silence; `unpriced` is what turns "this org burned tokens the platform
    // could not price" from an invisible zero into a `WHERE pricing_status =
    // 'unpriced'` query.
    //
    // NULL is "no claim", and it has TWO live populations — a query that
    // treats it as one will misread the ledger:
    //   1. rows written before this column existed. DELIBERATELY NOT
    //      BACKFILLED: inventing `'priced'` for them would manufacture exactly
    //      the false confidence the column exists to remove, and the rates in
    //      force at the time of those calls were never recorded, so they
    //      cannot be classified retroactively either;
    //   2. the runner row of a REMOTE-origin run (`runs.model_source IS NULL`),
    //      which resolves no platform model — its spend is accounted by the
    //      per-call proxy rows that carry their own status, so claiming
    //      `unpriced` would report a platform pricing gap that isn't one
    //      (`appstrate-event-sink.ts:resolveRunnerPricingStatus`).
    // What NULL never means is `priced`.
    pricingStatus: text("pricing_status").$type<PricingStatus>(),
    durationMs: integer("duration_ms"),
    // Proxy dedup key — one per upstream call minted by the proxy route.
    // Null on runner-source rows (they dedup on run_id instead).
    requestId: text("request_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("idx_llm_usage_api_key_id").on(table.apiKeyId),
    index("idx_llm_usage_user_id").on(table.userId),
    index("idx_llm_usage_run_id").on(table.runId),
    index("idx_llm_usage_chat_session_id").on(table.chatSessionId),
    index("idx_llm_usage_org_created").on(table.orgId, table.createdAt),
    // Proxy-source dedup: request_id is unique across all proxy rows.
    uniqueIndex("uq_llm_usage_proxy_request_id")
      .on(table.requestId)
      .where(sql`source = 'proxy' AND request_id IS NOT NULL`),
    // Runner-source dedup: at most one runner row per run. The metric event
    // carries a cumulative running total, so the row is not written once — it
    // is UPSERTED by every path that reports one (the metric event handler,
    // the finalize-time terminal snapshot) via a two-level MONOTONIC
    // `DO UPDATE` (a strictly higher cost wins; on an equal cost, a strictly
    // higher token total wins — so a zero-rate model still advances). This
    // index is what makes that upsert addressable, not a single-write gate.
    // The advance is additionally refused once the run reaches a terminal
    // status: from that instant the row is `settled` and a cursor consumer may
    // already have claimed it by serial id. See `services/llm-usage-ledger.ts`.
    uniqueIndex("uq_llm_usage_runner_run_id")
      .on(table.runId)
      .where(sql`source = 'runner' AND run_id IS NOT NULL`),
    // Tenant-integrity FK (CRIT-07): a ledger row's `run_id` is inseparable
    // from its `org_id` — a row attributed to a run MUST carry that run's own
    // org, so a caller-supplied run id can never bill spend onto another
    // tenant's run. NULL `run_id` rows (un-attributed proxy calls) pass (MATCH
    // SIMPLE). NOTE: created `NOT VALID` in migration 0020 (Drizzle cannot
    // express NOT VALID) so existing rows are never scanned at apply time;
    // enforcement applies to every INSERT/UPDATE from then on. Migration 0021
    // detaches mismatched legacy rows, then `VALIDATE CONSTRAINT`s it.
    //
    // DELETE ACTION is `SET NULL (run_id)` — the PostgreSQL 15+ column-list
    // form, so deleting a run nulls ONLY run_id and leaves the NOT-NULL org_id
    // intact (a plain composite SET NULL would null org_id too → error). Drizzle
    // cannot express the column list; the live action is hand-written in raw SQL
    // migration 0028. The `.onDelete("set null")` below is the closest Drizzle
    // approximation (only the column list is inexpressible).
    //
    // That approximation is NOT a safety net. A `db:push` against a live
    // database silently replaces `SET NULL (run_id)` with a plain composite
    // `SET NULL` (`confdelsetcols` → NULL); the breakage surfaces only at the
    // first run deletion, as `null value in column "org_id"`, and every run
    // deletion fails from then on. Production migrates via `migrate()` and never
    // `push`, which is what keeps this safe — do not run `db:push` against it.
    foreignKey({
      name: "llm_usage_run_id_org_id_fk",
      columns: [table.runId, table.orgId],
      foreignColumns: [runs.id, runs.orgId],
    }).onDelete("set null"),
    // Tenant-integrity FK for chat attribution — mirror of the CRIT-07 run FK
    // above: a ledger row's `chat_session_id` is inseparable from its `org_id`,
    // so a caller-supplied session id can never attribute spend onto another
    // tenant's session. NULL `chat_session_id` rows pass (MATCH SIMPLE). Also
    // created NOT VALID in the migration (Drizzle cannot express NOT VALID) so
    // existing rows are never scanned at apply time. DELETE action is
    // `SET NULL (chat_session_id)` — same column-list detach as the run FK above,
    // hand-written in raw SQL migration 0028; the `.onDelete("set null")` here is
    // the closest Drizzle approximation, fail-loud if ever materialised (see the
    // run FK above).
    foreignKey({
      name: "llm_usage_chat_session_id_org_id_fk",
      columns: [table.chatSessionId, table.orgId],
      foreignColumns: [chatSessions.id, chatSessions.orgId],
    }).onDelete("set null"),
    // INSERT invariant: exactly one principal. After FK cleanup (api_key /
    // user deleted) both may become NULL — the row survives for audit /
    // billing retention, so we don't enforce "exactly one" forever.
    check("llm_usage_principal_single", sql`api_key_id IS NULL OR user_id IS NULL`),
    // Source-consistency invariant: a proxy row always carries its dedup key.
    // (There is deliberately NO runner-has-run-id CHECK: a runner row is BORN
    // with a run_id — the single ledger writer `recordLlmUsage` inserts it from
    // the run's own id, see llm-usage-ledger.ts — but a later run deletion
    // detaches it to NULL, which the dropped CHECK would have forbidden.)
    check("llm_usage_proxy_has_request_id", sql`source <> 'proxy' OR request_id IS NOT NULL`),
    // Money floor. This ledger is what billing reads (the billing module's sweeper
    // debits credits off it by serial-id cursor), and the runner upsert advances a row
    // MONOTONICALLY on cost — a negative value would both credit an org for
    // spending and pin the row below every later advance. Enforced in the column
    // rather than only in `recordLlmUsage`, which is a single code path away from
    // being bypassed. Added validated in migration 0029 — see the sibling floor
    // on `runs.cost` for why it is not split into `NOT VALID` + `VALIDATE`.
    check("llm_usage_cost_usd_non_negative", sql`cost_usd >= 0`),
    // A payer is recorded iff the member's own credential paid. Compared as text: the enum
    // label `user` is unusable in the transaction that adds it, and drizzle applies every
    // pending migration in one.
    check(
      "llm_usage_payer_iff_user_source",
      sql`(credential_source::text IS NOT DISTINCT FROM 'user') = (payer_user_id IS NOT NULL)`,
    ),
    // Closed vocabulary — same NULL-friendly semantics as the run-level twin
    // (`runs_cost_pricing_status_valid`): a pre-feature row carries no verdict.
    check(
      "llm_usage_pricing_status_valid",
      sql`pricing_status IN ('priced', 'partial', 'unpriced')`,
    ),
  ],
);

export const schedules = pgTable(
  "package_schedules",
  {
    id: text("id").primaryKey(),
    packageId: text("package_id")
      .notNull()
      .references(() => packages.id, { onDelete: "cascade" }),
    // Actor the scheduled run executes as. Exactly one of userId / endUserId is
    // set; there is no org-level/system schedule principal.
    userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
    endUserId: text("end_user_id").references(() => endUsers.id, {
      onDelete: "cascade",
    }),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    spaceId: text("space_id")
      .notNull()
      .references(() => spaces.id, { onDelete: "cascade" }),
    name: text("name"),
    enabled: boolean("enabled").default(true).notNull(),
    // Set only when the system disabled the row.
    disabledReason: scheduleDisabledReasonEnum("disabled_reason"),
    cronExpression: text("cron_expression").notNull(),
    // NOT NULL (migration 0051): the column always had `DEFAULT 'UTC'`, so a
    // NULL could only come from a writer passing one explicitly — and three
    // readers in `services/scheduler.ts` compensated with `?? "UTC"`. One
    // default, in one place.
    timezone: text("timezone").default("UTC").notNull(),
    input: jsonb("input").$type<Record<string, unknown>>(),
    // What each run it fires says to the agent. NULL: nothing.
    message: jsonb("message").$type<Pick<RecordedMessage, "text">>(),
    modelIdOverride: text("model_id_override"),
    generationConfigOverride: jsonb("generation_config_override").$type<ModelGenerationSettings>(),
    /**
     * RETIRED — a run takes the instance's `PROXY_URL`. Read only by
     * `scripts/migration/0075-retire-run-proxy-selection.ts` and the boot guard's `0075` entry; the
     * follow-up release drops it.
     */
    proxyIdOverride: text("proxy_id_override"),
    // Version pin. Either a literal label ("1.2.3") or a dist-tag
    // ("latest", "next"). Resolved at fire time the same way the run
    // route resolves `?version=`.
    versionOverride: text("version_override"),
    // Per-schedule integration connection overrides — frozen at schedule
    // creation/edit (mirrors `dependencyOverrides` on runs). Same shape as
    // `runs.connectionOverrides`, and the same floor rule at fire time: it
    // only adds to an admin pin's or an enforced org default's set.
    connectionOverrides: jsonb("connection_overrides").$type<Record<string, string[]>>(),
    // Per-schedule dependency version overrides — frozen at schedule
    // creation/edit, forwarded to each fired run's `runs.dependencyOverrides`.
    // Shape: { "@scope/dep": "draft" | "<semver|dist-tag>" }.
    // Keys may name a declared skill OR integration dependency; `"draft"` opts
    // that dependency into its working copy for the dev edit loop, any other
    // value replaces the manifest pin. Mirrors `runs.dependencyOverrides`.
    dependencyOverrides: jsonb("dependency_overrides").$type<Record<string, string>>(),
    lastRunAt: timestamp("last_run_at", { withTimezone: true }),
    nextRunAt: timestamp("next_run_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("idx_schedules_package_id").on(table.packageId),
    index("idx_schedules_user_id").on(table.userId),
    index("idx_schedules_end_user_id").on(table.endUserId),
    index("idx_package_schedules_org_id").on(table.orgId),
    index("idx_package_schedules_space_id").on(table.spaceId),
    check(
      "package_schedules_exactly_one_actor",
      sql`(user_id IS NOT NULL) <> (end_user_id IS NOT NULL)`,
    ),
    check(
      "package_schedules_enabled_has_no_disabled_reason",
      sql`NOT enabled OR disabled_reason IS NULL`,
    ),
  ],
);
