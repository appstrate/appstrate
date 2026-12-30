// SPDX-License-Identifier: Apache-2.0

import {
  MODEL_ERROR_RETRYABLE_BY_CATEGORY,
  modelErrorReason,
  type ModelErrorCategory,
  type ModelErrorReason,
} from "@appstrate/core/model-error";
import type { z } from "zod";
import type {
  AgentMessageDeclaration,
  RecordedMessage,
  ReportedMessage,
} from "@appstrate/core/agent-message";
import type { ApiAccess } from "@appstrate/core/api-access";
import type { ClientTool } from "@appstrate/core/client-tools";
import type { ModelCost, ModelInputModality } from "@appstrate/core/module";
import type { AskedQuestion, QuestionOutcome } from "@appstrate/core/question";
import type { TokenUsage } from "@appstrate/core/token-usage";
import type {
  CredentialDeathCause,
  ModelApiShape,
  PiModelDialect,
} from "@appstrate/core/sidecar-types";
import type { ModelGenerationCapabilities } from "@appstrate/core/model-generation";
import type { ModelGenerationSettings } from "@appstrate/core/model-generation";
import type {
  ConnectionResolutionSource,
  ConnectionResolutionWarningCode,
  GovernanceLevel,
} from "@appstrate/core/integration";

export {
  ASSIGNABLE_ORG_ROLES,
  assignableRolesForMember,
  canLeaveOrg,
  canRemoveMember,
  type AssignableOrgRole,
} from "./member-role-policy.ts";

export type { WebhookInfo, WebhookCreateResponse, WebhookDelivery } from "./webhooks.ts";
import type {
  AgentIntegrationEntry,
  ConnectionAction,
  ConnectionScope,
  ReachAccessWire,
} from "./integrations.ts";
export { CONNECTION_ACTIONS, CONNECTION_SCOPES, OAUTH_CLIENT_ACTIONS } from "./integrations.ts";
export type {
  AccessibleIntegrationConnection,
  AgentIntegrationEntry,
  ConnectionAction,
  ConnectionReach,
  ConnectionScope,
  ConsumingAgentSummary,
  IntegrationAgentResolution,
  IntegrationAuthStatus,
  IntegrationCandidate,
  IntegrationConnection,
  IntegrationManifestAuth,
  IntegrationManifestView,
  IntegrationOAuthClient,
  SpaceIntegrationDefault,
  OAuthClientAction,
  ReachAccessWire,
  IntegrationPin,
  GovernanceLevel,
  AdminPinValue,
  OrgIntegrationDefaultView,
  OrgIntegrationPinView,
  OrgNameableConnection,
  IntegrationSummary,
} from "./integrations.ts";

export type { UserProfile } from "@appstrate/db/schema";
import type { PackageType } from "@appstrate/core/validation";
export type { PackageType };

export type { RunArtifactsSummary } from "@appstrate/db/schema";
import type {
  ModelConfigProvidedBy,
  RunArtifactsSummary,
  RunSize,
  ScheduleDisabledReason,
} from "@appstrate/db/schema";
import type { ModelCredentialOwner, ModelPayer } from "@appstrate/core/model-payer";
import type { SandboxEgress } from "@appstrate/core/sandbox-egress";

export type { ListEnvelope } from "@appstrate/core/list-query";

import type { RunStatus as _RunStatus } from "@appstrate/core/run-status";
import type { PricingStatus as _PricingStatus } from "@appstrate/db/pricing-status";

/**
 * Wire-shape Run DTO returned to API consumers. The Drizzle `Run` row keeps
 * camelCase field names internally (Better Auth blocker); this is the single
 * snake_case wire surface every JSON response uses. The universal
 * DB-convention names (`id`, `packageId`, `createdAt`, `runOrigin`, …) stay
 * camelCase — by their literal name, never by suffix.
 */
/** A model-call failure as a run carries it on the wire. */
export interface RunModelError {
  /** The known cause of the failure, when its text names one. */
  reason?: ModelErrorReason;
  category: ModelErrorCategory;
  /** Whether a new attempt, unchanged, might succeed — derived from `category`. */
  retryable: boolean;
  /** The provider's HTTP status, when the failure carried one. */
  status: number | null;
  /** The provider's own sentence, when its response body carried one. */
  message: string | null;
}

/** The one projection of the `model_error_*` columns onto {@link RunModelError}. */
export function runModelErrorWire(columns: {
  terminalError?: string | null;
  category: ModelErrorCategory | null;
  status: number | null;
  message: string | null;
}): RunModelError | null {
  if (!columns.category) return null;
  const reason = columns.terminalError ? modelErrorReason(columns.terminalError) : undefined;
  return {
    ...(reason && { reason }),
    category: columns.category,
    retryable: MODEL_ERROR_RETRYABLE_BY_CATEGORY[columns.category],
    status: columns.status,
    message: columns.message,
  };
}

export interface RunWireDto {
  id: string;
  packageId: string | null;
  userId: string | null;
  endUserId: string | null;
  apiKeyId: string | null;
  orgId: string;
  spaceId: string;
  scheduleId: string | null;
  status: _RunStatus;
  input: unknown;
  /**
   * What was said to the agent, as sent; for a message of a chat conversation, what its author wrote.
   * Null without one, and when the caller may not read it (`message_withheld`).
   */
  message: RecordedMessage | null;
  /** The run has a message that the caller may not read. */
  message_withheld: boolean;
  /** The exchange that the calling application says came before `message`; null for none, and for who may not read it. */
  reported_history: ReportedMessage[] | null;
  /**
   * The tools the calling application declared at launch and executes itself; null when it declared
   * none and answered no call of the run before.
   */
  client_tools: ClientTool[] | null;
  result: unknown;
  /**
   * Terminal summary of the run's `outputs/` sweep — `{ status, published,
   * failed }`. `status: "partial"` means at least one deliverable was LOST
   * (upload abandoned after retries, or over the per-file cap); the failed
   * names + codes let the UI surface a warning. Null when the run
   * swept no `outputs/`. Independent of `status` above (a successful run can
   * still be `artifacts.status: "partial"`).
   */
  artifacts: RunArtifactsSummary | null;
  checkpoint: unknown;
  error: string | null;
  /**
   * What a run that failed on a model call failed on, classified once at finalize
   * ({@link RunModelError}); `null` on every other run, and on a run finalized before the
   * platform recorded it. Read this, never `error`'s text, to say why.
   */
  model_error: RunModelError | null;
  metadata: unknown;
  started_at: string | null;
  completed_at: string | null;
  duration: number | null;
  cost: number | null;
  /**
   * How much of {@link cost} is backed by real per-token rates:
   * `"priced"` (all of it), `"partial"` (part of the consumption had no rate
   * and was priced at zero — the figure is a FLOOR), `"unpriced"` (nothing
   * could be priced — a `0` here is an absence of pricing, not a free run).
   * `null` on runs finalized before the column existed and on runs that
   * produced no ledger rows; never assume `"priced"` from it.
   */
  cost_pricing_status: _PricingStatus | null;
  runNumber: number | null;
  token_usage: TokenUsage | null;
  version_label: string | null;
  /**
   * Unambiguous reference to the agent definition the run executed:
   * `"draft"` when the mutable draft ran with unpublished changes (or no
   * version was ever published), the concrete semver (e.g. `"2.1.0"`) when
   * the run executed that published definition (or a draft identical to it).
   */
  version_ref: string;
  model_label: string | null;
  model_source: ModelPayer | null;
  /** Effective generation controls frozen at kickoff and raw override layer. */
  generation: ModelGenerationSettings | null;
  generation_override: ModelGenerationSettings | null;
  runner_name: string | null;
  runner_kind: string | null;
  agent_scope: string | null;
  agent_name: string | null;
  runOrigin: string | null;
  contextSnapshot: unknown;
  modelCredentialId: string | null;
  connection_overrides: unknown;
  /**
   * Per-run dependency version overrides — `{ "@scope/name": "draft" |
   * "<spec>" }`. Present when the caller opted a dependency out of the
   * published-only resolution; a non-null map (esp. with a `"draft"` value)
   * means the run is NOT reproducible from its `version_ref` alone.
   */
  dependency_overrides: unknown;
  /**
   * What launched the run through the platform: a run's tool call, and the chat conversation that run
   * is a message of. Null for a launch from REST, the CLI, a schedule or an external MCP client.
   */
  origin_run_id: string | null;
  origin_chat_session_id: string | null;
  /** The tool call of that origin that launched the run. */
  origin_tool_call_id: string | null;
  /**
   * The root of the run tree this run belongs to: set on a run its parent (`origin_run_id`)
   * launched with the platform's native `start_run` tool, null on every other run.
   */
  root_run_id: string | null;
  /** The run this one continues (`previous_response_id` at its launch); null also once it is deleted. */
  previous_response_id: string | null;
  /** The run that opened the exchange this run is in; null on a run that continues none. */
  exchange_id: string | null;
  /** The chat conversation this run is a message of; null on every other run. */
  message_session_id: string | null;
  /**
   * The key of `input` that holds what the person said, as the manifest the run executes names it;
   * null when it names none, or for a run launched before it was recorded. An assistant's run has one too.
   */
  message_field: string | null;
  /** The agent was its owner's personal assistant at launch. */
  of_assistant: boolean;
  /**
   * The tool calls the run's assistant messages carry, counted as they are recorded; null = not
   * recorded (a run launched before the count existed), never 0.
   */
  tool_call_count: number | null;
}

/**
 * A run another run's row names, the one that launched it or the one it continues: the fields of
 * that run's own row.
 */
export interface RelatedRun {
  id: string;
  runNumber: number | null;
  status: _RunStatus;
  spaceId: string;
  packageId: string | null;
  agent_name: string | null;
  package_ephemeral: boolean;
}

/**
 * What a set of runs adds up to: the runs below a run at every depth, without the run itself
 * (`sub_runs`), or those a filter keeps (`GET /api/orgs/{orgId}/runs/summary`).
 */
export interface SubRunsSummary {
  total: number;
  /** Not terminal. */
  active: number;
  /** `failed` or `timeout`. */
  failed: number;
  /** Null when none of them has a cost. */
  cost: number | null;
  /** The worst status among them (`unpriced`, then `partial`, then `priced`); null when none carries one. */
  cost_pricing_status: _PricingStatus | null;
  /** Null as soon as one of them has none recorded; 0 for no run. */
  tool_call_count: number | null;
}

/**
 * One integration connection resolved for a run, projected from the internal
 * `runs.resolved_connections` snapshot for display — one entry per bound
 * connection, so several may share an `integration_package_id`. The raw `connectionId`
 * is deliberately omitted — only display-safe fields cross the wire.
 */
export interface RunConnectionUsed {
  /** Integration package id (`@scope/integration`). */
  integration_package_id: string;
  /** Connection label, denormalized at kickoff. */
  label: string;
  /** Account identifier (email, sub), denormalized at kickoff. */
  account_id: string;
  /** The cascade layer that bound the connection. */
  source: ConnectionResolutionSource;
  /** The level of the pin or default behind `source`; null on another layer and on older runs. */
  level: GovernanceLevel | null;
}

/** A declared integration the run started bound to no connection, and why. */
export interface RunIntegrationUnboundWire {
  integration_package_id: string;
  code: ConnectionResolutionWarningCode;
  /** The cascade layer that chose no connection, on `integration_unbound` only. */
  source: ConnectionResolutionSource | null;
}

/** Run with enriched display names from LEFT JOINs (dashboard user, end-user, API key, schedule). */
export type EnrichedRun = RunWireDto & {
  user_name: string | null;
  end_user_name: string | null;
  api_key_name: string | null;
  schedule_name: string | null;
  /**
   * Name of the model connection the run was launched on (`modelCredentialId`), as it read at
   * launch; `null` for a built-in or aliased model, and an unserved one.
   */
  model_connection_label: string | null;
  /** The size the run's plan was sized to at launch, after the instance's ceiling; `null` for a run launched before it was recorded. */
  run_size: RunSize | null;
  /** The network ceiling the run's sandbox started under; `null` for a run without a sandbox, or launched before it was recorded. */
  sandbox_egress: SandboxEgress | null;
  /** Connections resolved for this run, for the "connexions utilisées" panel. Null when the agent declares no integrations. */
  connections_used: RunConnectionUsed[] | null;
  /** In declaration order; null when the run recorded none (no connection resolution ran). */
  integrations_unbound: RunIntegrationUnboundWire[] | null;
  /**
   * True when the caller has not read this run yet. Per recipient, so a
   * dashboard user and an end-user see independent state. Drives the unread
   * dot on run rows; `PUT /api/runs/{id}/read` clears it.
   */
  unread: boolean;
  /**
   * Per-run file counts, always present on enriched list rows. `input` is
   * the number of distinct stored files the run was given, in its input or
   * with a message the caller may read (none for a chat message, whose files
   * are its conversation's); `output` is the number of files it produced.
   */
  file_counts: { input: number; output: number };
  /** `origin_run_id`'s run; null without one, and when the caller may not read that run. */
  origin_run: RelatedRun | null;
  /** `previous_response_id`'s run; null without one, and when the caller may not read that run. */
  previous_run: RelatedRun | null;
  /**
   * Whether a run or a chat message continues this run's question, one the caller may not read
   * included; false for a run that asked nothing, or whose question was abandoned.
   */
  answered: boolean;
  /** The run that answered this one's question; null until then, and when the caller may not read it. */
  answered_by_run_id: string | null;
  /** Null for a run with none below it. A run launched through the MCP server is below no run. */
  sub_runs: SubRunsSummary | null;
  /** True if the run's source package is an inline/ephemeral shadow (POST /api/runs/inline). */
  package_ephemeral: boolean;
  /** For inline runs only — snapshot of the manifest submitted at run time. Null after compaction. */
  inline_manifest?: Record<string, unknown> | null;
  /** For inline runs only — snapshot of the prompt submitted at run time. Null after compaction. */
  inline_prompt?: string | null;
  /** Detail read only — the last message of an ended run that gave no `output`, else null. */
  final_message?: string | null;
  /** Detail read only — whether the caller may reply to this run of their assistant, in the chat. */
  can_reply?: boolean;
  /**
   * Detail read only — whether the caller may go on with this run's exchange by a message,
   * whatever state it is in. The agent's input says what else the launch requires.
   */
  can_message?: boolean;
  /** Detail read only — the agent conversation of the caller's this run is a message of, in their chat. */
  agent_conversation_id?: string | null;
  /** Detail read only — what the run asked before it ended; null for a run that ended on no question. */
  question?: RunQuestion | null;
};

/** The question a run ended on, and who may still answer it. */
export interface RunQuestion {
  /** Null once the run's transcript was deleted. */
  asked: { call_id: string; questions: AskedQuestion[] } | null;
  /** How the run `answered_by_run_id` names answers it; null without one. */
  answer: QuestionOutcome | null;
  /**
   * Whom the run waits for: the person or the end-user it acts for, the run or the conversation that
   * launched it. Null once it was answered or abandoned, or when nobody is left who may answer.
   */
  awaiting: "user" | "end_user" | "run" | "chat" | null;
  /** Whether the caller is the one awaited, and may launch the run that answers. */
  can_answer: boolean;
  can_abandon: boolean;
}

// --- App Config Types ---

/**
 * Platform feature flags.
 *
 * Only *core* flags are statically typed here — flags derived from
 * environment variables owned by the core platform (opt-in integrations
 * like Google/GitHub OAuth, SMTP).
 *
 * Module-owned flags (e.g. `webhooks` from the webhooks module, `oidc`)
 * are contributed at boot via
 * `AppstrateModule.features` and flow through the index signature —
 * adding a new module never requires editing shared-types.
 */
export interface AppConfigFeatures {
  googleAuth: boolean;
  githubAuth: boolean;
  microsoftAuth: boolean;
  smtp: boolean;
  /** AUTH_DISABLE_SIGNUP — webapp hides "Create account" links and copy. */
  signupDisabled: boolean;
  /**
   * AUTH_BOOTSTRAP_TOKEN is set and unredeemed. The webapp
   * routes the user to `/claim` instead of `/login`, where they paste the
   * token + their owner credentials to seize ownership of a freshly-
   * installed unattended instance. Flips back to false once the token is
   * consumed. The token VALUE is never exposed in AppConfig — only the
   * pending-state boolean.
   */
  bootstrapTokenPending: boolean;
  /**
   * The instance has a sandbox backend (`SANDBOX_ADAPTER`), so an integration whose source is a
   * local MCP server can actually run. The SPA flags those as unavailable here when false.
   */
  localIntegrations: boolean;
  /** MODEL_COMPACTION_ENABLED — a loop summarizes a history that nears its model's window. */
  modelCompaction: boolean;
  [key: string]: boolean;
}

export interface AppConfig {
  features: AppConfigFeatures;
  legalUrls?: {
    terms?: string;
    privacy?: string;
  };
  trustedOrigins: string[];
  /**
   * Deployed build identity (APP_VERSION / GIT_SHA stamped into the image at
   * build time). Surfaced so the SPA can show which build is live. Absent on
   * source/dev runs → the UI falls back to "dev".
   */
  version?: {
    app: string;
    commit?: string;
  };
}

// --- Package Types ---

/** A reference to a skill or integration dependency with optional metadata. */
export interface ResourceEntry {
  id: string;
  version?: string;
  name?: string;
  description?: string;
  /**
   * Niveau 2 — agent's tool allowlist for an integration dependency.
   * Drives sidecar `tools/list` filtering and OAuth scope inference.
   *
   * Four cases, resolved by `resolveEffectiveToolSelection`
   * (`apps/api/src/services/integration-spawn-resolver.ts`): omitted inherits
   * the integration's declared `default_tools` (AFPS §4.4) — it does NOT mean
   * "all tools" and does NOT collapse to `[]`; `[]` selects none; `[..]`
   * selects exactly those; and the §4.4 wildcard literal `"*"` opts into every
   * upstream tool (only valid when the integration declares
   * `allow_undeclared_tools: true`, §7.8). Ignored for non-integration
   * resource types.
   */
  tools?: string[] | "*";
  /**
   * Niveau 2 — agent's explicit OAuth scope escape hatch for an
   * integration dependency, unioned with scopes inferred from `tools`.
   * `undefined` defaults to "none beyond inference". Ignored for
   * non-integration resource types.
   */
  scopes?: string[];
  /**
   * When the depended-on integration declares multiple auth methods,
   * selects which `auths.<key>` entry this agent dependency uses.
   * AFPS §4.1. `undefined` keeps the runtime's existing resolver
   * cascade behaviour (any accessible connection on the integration).
   * Ignored for non-integration resource types.
   */
  auth_key?: string;
  /** AFPS §4.4 — no run starts without a connection for it. Integration resources only. */
  required?: boolean;
  /** Limit on `api_call`; absent = none. Integration resources only. */
  api_access?: ApiAccess;
  /** Announced at start, read when needed; absent = loaded at start. Skill resources only. */
  on_demand?: boolean;
}

// --- Run Types ---

// Value re-exports come from `@appstrate/db/run-status`, NOT the schema
// barrel: this module is consumed by the SPA, and a value import from
// `@appstrate/db/schema` cannot be elided by the bundler — it shipped
// drizzle-orm plus all 18 schema files (table + column names included) to
// the browser. `run-status.ts` is import-free, so there is one list of statuses.
export { TERMINAL_RUN_STATUSES, ACTIVE_RUN_STATUSES } from "@appstrate/db/run-status";

// --- Auth policy ---

// Same bundler rule as the run statuses above: `password-policy.ts` is
// import-free, so re-exporting its values here lets the SPA's auth forms read
// the bounds Better Auth actually enforces instead of restating them. They
// restated the minimum as 6 while the server enforced 8.
// Only the minimum crosses to the SPA: it is the bound the client-side forms
// state and enforce. The maximum is enforced server-side only (Better Auth +
// the Zod request schemas), so re-exporting it here would be an unused export.
export { MIN_PASSWORD_LENGTH } from "@appstrate/db/password-policy";

// --- Schedule Types ---

/**
 * Wire-shape Schedule DTO — snake_case fields exposed to the API consumer.
 * Diverges from the Drizzle `Schedule` row (which stays camelCase internally)
 * because Drizzle field names are a private implementation detail.
 */
export interface ScheduleWireDto {
  id: string;
  packageId: string;
  userId: string | null;
  endUserId: string | null;
  orgId: string;
  spaceId: string;
  name: string | null;
  enabled: boolean;
  /** The system act that disabled the schedule — `null` when enabled or paused by a person. */
  disabled_reason: ScheduleDisabledReason | null;
  cron_expression: string;
  timezone: string;
  /** What each run it fires says to the agent. */
  message: Pick<RecordedMessage, "text"> | null;
  input: Record<string, unknown> | null;
  generation_config_override: ModelGenerationSettings | null;
  model_id_override: string | null;
  version_override: string | null;
  connection_overrides: Record<string, string[]> | null;
  dependency_overrides: Record<string, string> | null;
  last_run_at: string | null;
  next_run_at: string | null;
  createdAt: string;
  updatedAt: string;
}

export type EnrichedSchedule = ScheduleWireDto & {
  /**
   * Display name of the scheduled agent: its draft manifest's `display_name`,
   * else its package id — the name the package catalog shows.
   */
  agent_name: string;
  /** Display name of the actor (member or end-user) the schedule runs as. */
  actor_name: string | null;
  /** Which actor kind owns the schedule run. Null for org/system-owned schedules. */
  actor_type: "user" | "end_user" | null;
  /**
   * Runs of this schedule currently in a non-terminal status (`pending` or
   * `running`), across every run it ever produced.
   */
  running_runs: number;
  /**
   * Runs of this schedule **the caller** has not read yet. Scoped
   * to the requesting actor, like `EnrichedRun.unread` — a member and an
   * end-user never observe each other's read state.
   */
  unread_count: number;
  /** Highest `runNumber` this schedule ever produced; 0 when it never fired. */
  last_run_number: number;
};

// --- Organization Types ---

// `OrgRole` is owned by `@appstrate/core/permissions` (the RBAC vocabulary
// source of truth). The pgEnum in `packages/db/src/schema/enums.ts` lists
// the same values; any drift is caught at typecheck by the
// `Record<OrgRole, ReadonlySet<Permission>>` role-grant matrix in
// `apps/api/src/lib/permissions.ts` (an exhaustive Record fails when a
// role is added to one side and not the other).
import type {
  OrgRole,
  SpaceAssignment,
  spaceRoleReferenceSchema,
} from "@appstrate/core/permissions";
export type { OrgRole };

/** Re-exported from core so the OpenAPI `SpaceAssignment` component can be
 * registered against it — reached only by name.
 *
 * @openapiMirror
 */
export type { SpaceAssignment };

import type { orgSettingsWireSchema } from "@appstrate/core/permissions";
/** The org settings as the API serves them (`GET /api/orgs/{orgId}/settings`). */
export type OrgSettings = z.output<typeof orgSettingsWireSchema>;

/**
 * Mirrored by an OpenAPI response schema, and reached only by name.
 *
 * `verify:openapi` step #7 walks `responseTypeRegistry` in
 * `apps/api/src/openapi/response-type-registry.ts`, where the link is the
 * *string* `sharedTypeName: "OrganizationMember"`, and resolves it through the TypeScript
 * Compiler API (`scripts/lib/ts-interface-required-keys.ts`, which throws
 * `"… is not exported from @appstrate/shared-types"` when the name stops being
 * exported). No import statement exists for the dead-code gate to follow, which
 * is why this and its siblings carry `@openapiMirror` — see `knip.config.ts`.
 *
 * @openapiMirror
 */
export interface OrganizationMember {
  orgId: string;
  userId: string;
  role: OrgRole;
  joinedAt: string;
  displayName?: string;
  email?: string;
  /** The spaces this member reaches, among those whose member list the caller may read. */
  spaces: OrganizationMemberSpace[];
  /** Their own override of the org default in their personal space; `null` = no override. Omitted without `members:change-role`. */
  personal_space_role?: SpaceRoleAssignment | null;
  /** Their role there by the org default alone. Omitted without `members:change-role`. */
  personal_space_default_role?: SpaceRoleNamedReference;
}

/** A role given to someone: one preset, or one custom role. */
export type SpaceRoleAssignment = z.infer<typeof spaceRoleReferenceSchema>;

/** A role as responses serve it: the reference plus its display `name`. */
export type SpaceRoleNamedReference = SpaceRoleAssignment & { name: string };

/** One space an org member reaches — the per-member projection of `GET /api/spaces/:id/members`. */
export interface OrganizationMemberSpace {
  id: string;
  name: string;
  source: SpaceMember["source"];
  role: SpaceMember["role"];
}

/** Mirrored by an OpenAPI response schema and reached only by name — see
 * `OrganizationMember` above and `knip.config.ts`.
 *
 * @openapiMirror
 */
export interface OrganizationWithRole {
  id: string;
  name: string;
  slug: string;
  /** `lucide:<name>`, `emoji:<one emoji>` or a base64 WebP or PNG data URI; `null` when unset. */
  icon: string | null;
  /** A palette key (`@appstrate/core/appearance`); `null` = derived from the id. */
  color: string | null;
  createdAt: string;
  role: OrgRole;
  /** Org-level effective set in this org, ceiling-applied (RBAC spec §6.5). */
  permissions: string[];
  /** When this organization's deletion was reserved, or null; repeat the DELETE to recover. */
  deleting_at: string | null;
}

/** Mirrored by an OpenAPI response schema and reached only by name — see
 * `OrganizationMember` above and `knip.config.ts`.
 *
 * @openapiMirror
 */
export interface OrgInvitation {
  id: string;
  email: string;
  role: OrgRole;
  /** Space memberships applied when the invitation is accepted (RBAC spec §5). */
  space_assignments: SpaceAssignment[];
  token: string;
  /** `declined`: the invitee turned it down; listed until it would have expired. */
  status: "pending" | "declined";
  expiresAt: string;
  createdAt: string;
}

import type { SchemaWrapper } from "@appstrate/core/form";

// --- Unified Me Connections (R1 refactor) ----------------
// User-scope view of a user's integration connections under a single
// shape. Backs `GET /api/me/connections`.

export type MeConnectionKind = "integration";

export interface MeConnectionEntry {
  /** Stable connection id (uuid). */
  connection_id: string;
  kind: MeConnectionKind;
  /** Display label set by the user. */
  label: string;
  scopes_granted: string[];
  /** Scopes a server asked for (`insufficient_scope`) that the connection does not hold. */
  requested_scopes: string[];
  connected_at: string;
  /** Last user-initiated reconnect; `null` when none is recorded. */
  reconnected_at: string | null;
  /** Newest call journaled with the connection (runs, chat, credential proxy); `null` when none. */
  lastUsedAt: string | null;
  needs_reconnection: boolean;
  /** Why the credential died; null while healthy, or when the cause is not recorded. */
  needs_reconnection_cause: CredentialDeathCause | null;
  /** When it died (RFC 3339); null under the same conditions as the cause. */
  needs_reconnection_at: string | null;
  expiresAt: string | null;
  /** Human-friendly identity (`account_email`, sub claim). */
  identity: string;
  /** Which auth slot this connection satisfies. */
  auth_key: string;
  scope: ConnectionScope;
  /** Spaces whose members may use it. */
  shared_spaces: { id: string; name: string }[];
  /** Its access as `PUT …/access` takes it (the chosen spaces within the credential's binding). */
  access: ReachAccessWire;
  /** Actions the caller may take on this connection. */
  allowed_actions: ConnectionAction[];
  /** Spaces the caller may share this connection into. */
  shareable_spaces: { id: string; name: string }[];
  /** The space its renewal is started in; `null` exactly when `reconnect` is not allowed. */
  reconnect_space_id: string | null;
  /** Why `reconnect` is not allowed; `null` exactly when it is. */
  reconnect_blocked_by: "unidentified_account" | "no_space" | null;
  /** Dead and not renewable: the space to connect its replacement in, if any. */
  replacement_space_id: string | null;
  /** What binds it for the whole space; while set, unshare and delete answer 409. */
  locked_by: "admin_pin" | "org_default" | null;
  /** Where that pin or default is stored (`space` | `organization`); `null` when unlocked. */
  locked_by_level: GovernanceLevel | null;
  /** Distinct agents declaring this integration, run where it serves: owner's spaces and shares. */
  reused_by_agents: number;
  org: { id: string; name: string };
  /** The one space a space-scoped connection lives in; `null` for an org-scoped one. */
  space: { id: string; name: string } | null;
  /** Where an org-scoped connection was connected from; `null` when unknown or space-scoped. */
  origin_space: { id: string; name: string } | null;
}

export interface MeConnectionSourceGroup {
  kind: MeConnectionKind;
  /** Integration package id. */
  source_id: string;
  display_name: string;
  logo: string;
  total_connections: number;
  connections: MeConnectionEntry[];
}

/**
 * Fields shared by every package row when listed (agent, skill, or integration).
 * Concrete list shapes (`AgentListItem`, `OrgPackageItem`) extend this with
 * what their respective list endpoints additionally return.
 */
export interface BasePackageListItem {
  id: string;
  source: "system" | "local";
  version: string | null;
  // `description`/`scope`/`forked_from` are emitted by some package shapes but
  // not others (the agent list omits `forked_from`; the org-package list omits
  // `scope`; manifest-derived `description` may be absent), so they are
  // optional at the base and re-required on the concrete shapes that always
  // emit them.
  description?: string | null;
  scope?: string | null;
  forked_from?: string | null;
}

/** One integration an agent of the index uses, named and drawn from its pinned manifest. */
export interface AgentListIntegration {
  id: string;
  /** The manifest's `display_name`, the id when it declares none. */
  name: string;
  /** The manifest's `icon`, `null` when it declares none. */
  icon: string | null;
  required: boolean;
  /** Declares `auths`; `false` for an unauthenticated integration, which binds no connection. */
  authenticated: boolean;
}

export interface AgentListItem extends BasePackageListItem {
  /** The spaces of the index where the agent is active, its home first when it is one of them, then in the order of the space listing. */
  space_ids: string[];
  /** The spaces of `space_ids` where the caller may write the agent a first message; a dashboard session only. */
  message_space_ids?: string[];
  /** The home space when the caller reaches it, `null` otherwise (system package, withheld home). */
  home_space_id: string | null;
  /** AFPS manifest `icon`, read as written (the client parses it); `null` when absent. */
  icon: string | null;
  /** Palette key from `_meta["dev.appstrate/ui"].color`; `null` = derived from the id. */
  color: string | null;
  /** The input field that holds what a person says, named by its saved manifest: it is made to be talked to. */
  message_field: string | null;
  /** The message its saved manifest declares it takes; `null` when it takes none. */
  message: AgentMessageDeclaration | null;
  display_name?: string;
  schema_version?: string;
  author?: string;
  keywords: string[];
  dependencies: {
    /** Withheld from a summary read — `agents:run` without `agents:read`. */
    skills?: Record<string, string>;
    integrations: Record<string, string>;
  };
  /** The integrations a launch with `version` omitted uses (inert ones, and on a single-space index optional inactive ones, left out). */
  integrations: AgentListIntegration[];
  /** Required integrations not active in the space (they refuse the launch); single-space index only. */
  inactive_required_integrations?: string[];
  running_runs: number;
  /** Runs of this agent the caller has not read yet (per recipient, like a schedule's). */
  unread_count: number;
  /** A published version (or a system agent): launching without a version selector resolves. */
  published: boolean;
  /** The caller's own assistant: nobody else is listed one. */
  is_assistant: boolean;
  type: PackageType;
  /** Always emitted by the agent-list mapper (`@scope` or null). */
  scope: string | null;
}

/**
 * What the library says about one package in the space a detail was read from:
 * why it is placed there (`via`), whether the space runs it (`state`), who
 * shared it, and the organization offer. A projection of the library's cell,
 * never a second computation (`packageAvailabilityIn`).
 */
export interface PackageAvailability {
  via: "home" | "shared" | "system" | "organization";
  state: "active" | "inactive" | "none";
  shared_by: { user_id: string; name: string } | null;
  /** Its whole access as `PUT …/access` takes it: the team axis and the chosen team spaces. */
  access: ReachAccessWire;
  /** What the caller may change through `PUT …/access`: the offer, the chosen team spaces. */
  allowed_actions: ("set_axis" | "choose_spaces")[];
  /** A system package the deployment activates in every space: it takes no offer. */
  active_by_default: boolean;
}

export interface AgentDetail {
  id: string;
  /** AFPS manifest `icon`, read as written (the client parses it); `null` when absent. */
  icon: string | null;
  /** Palette key from `_meta["dev.appstrate/ui"].color`; `null` = derived from the id. */
  color: string | null;
  message_field: string | null;
  /** Manifest-derived; may be absent (the SPA falls back to the id). */
  display_name?: string;
  description?: string;
  source: "system" | "local";
  dependencies: {
    /**
     * The agent's composition — withheld from a summary read (`agents:run`
     * without `agents:read`, RBAC spec §3.4) like `manifest` and `prompt`.
     *
     * `version`/`name`/`description` are emitted only when present on the
     * manifest skill ref (handler spreads them conditionally) — AFPS §4.1.
     *
     * `home_writable` is always present: it says whether THIS caller may run
     * that skill's DRAFT (`dependency_overrides: { "@scope/skill": "draft" }`),
     * which the run routes refuse to anyone who cannot write it. The launch
     * form offers the option only where it is `true`.
     */
    skills?: {
      id: string;
      version?: string;
      name?: string;
      description?: string;
      home_writable: boolean;
    }[];
    /**
     * Niveau 2 — agent's integration declarations (`dependencies.integrations`
     * + `integrations_configuration`) flattened by `parseManifestIntegrations`.
     * Always populated (system + user agents, full read + summary read), so the
     * dashboard's Connexions tab can render the integration-connection status
     * without depending on the optional `manifest` field below — and so a
     * runner, who holds `integrations:connect` and no `agents:read`, can see
     * which accounts the agent it launches needs.
     */
    integrations: AgentIntegrationEntry[];
  };
  /** The message a launch of this definition takes; `null` when it takes none. */
  message: AgentMessageDeclaration | null;
  /**
   * The agent's single parameter schema plus the per-space layers the
   * launch form needs: `values` are the editor's stored defaults (layer 2 of
   * the input resolution) and `locked_fields` the fields it froze — not asked
   * at launch, and refused if a caller sets them. `organization.values` are
   * the organization's, which a field the space leaves unset takes at launch.
   */
  input: SchemaWrapper & {
    values: Record<string, unknown>;
    locked_fields: string[];
    organization: { values: Record<string, unknown> };
    /** The values a launch starts from (space, else organization) and the level of each field. */
    in_force: {
      values: Record<string, unknown>;
      sources: Record<string, "space" | "organization">;
    };
  };
  output?: SchemaWrapper;
  running_runs: number;
  last_run: {
    id: string;
    status: string;
    /** As `EnrichedRun` returns it. */
    answered: boolean;
    /** `runs.started_at` is NOT NULL (defaultNow); Date server-side, ISO string on the wire. */
    started_at: Date | string;
    duration: number | null;
  } | null;
  /** Omitted for system agents (the SPA treats absence as "no timestamp"). */
  updatedAt?: string | null;
  prompt?: string;
  scope: string | null;
  version: string | null;
  /**
   * WHICH definition every manifest-derived field above was projected from:
   * `draft` is the author's working copy, `published` a `package_versions`
   * snapshot (the `latest` one, or the one an explicit `?version=` named).
   * The identity is apart: `display_name`, `icon`, `color` and
   * `message_field` are the draft's for every reader, as the index shows them.
   *
   * `definition: "draft"` with `home_writable: false` is the one pair a reader
   * must act on: nothing is published yet, the page is showing the author's
   * work in progress, and a launch with no selector answers
   * `404 no_published_version` — so the SPA renders the read-only banner and
   * disables Launch instead of offering a button that cannot work.
   */
  definition: "draft" | "published";
  manifest?: Record<string, unknown>; // Raw manifest from DB (user agents only)

  callback_url?: string;
  version_count?: number;
  has_unarchived_changes?: boolean;
  /** Authoring history: withheld from a summary read, with `version_count`. */
  forked_from?: string | null;
  /**
   * The space whose `agents:write` governs this agent
   * (`packages.home_space_id`) — emitted ONLY when the caller reaches that
   * space. `null` means "not a space you can see": a home whose id is withheld
   * (a colleague's personal space, readable through a placement but never
   * nameable), or a system agent, which the platform ships into every space
   * instead of housing in one. Read {@link home_writable}, never this field, to
   * decide whether a write may be offered.
   */
  home_space_id: string | null;
  /**
   * Whether THIS caller holds `agents:write` in the home space — the exact
   * predicate the write routes enforce. Computed server-side
   * (`homeWireForCaller`); the SPA derives no write authority of its own.
   * Always emitted, INCLUDING on a summary read: an absent boolean would read
   * as "not answered yet" rather than "no".
   */
  home_writable: boolean;
  /**
   * Whether THIS caller holds `agents:delete` in the home space — the exact
   * predicate `DELETE /api/packages/agents/{scope}/{name}` enforces, from the
   * same server-side computation. A field of its own because `agents:delete` is
   * an INDEPENDENT permission string: every preset that writes also deletes, so
   * it equals {@link home_writable} for a preset-only organization, but a custom
   * space role is an arbitrary bundle and may grant one without the other.
   * Always emitted.
   */
  home_deletable: boolean;
  /**
   * Whether THIS caller holds `agents:share` in the home space — the predicate
   * the THREE `/shares` routes that change the audience enforce (offer, list,
   * revoke), from the same server-side computation. Activating an offered
   * package is not one of them: it is the recipient's own act on their own
   * space and asks for no `share`. Sharing is a third verb on the home, not a
   * synonym for writing: a custom role may hold one without the other. Always
   * emitted.
   */
  home_shareable: boolean;
  /**
   * Run timeout actually enforced, in seconds: the manifest's `timeout` (or the
   * platform default when it declares none) clamped to this deployment's
   * `PLATFORM_RUN_LIMITS.timeout_ceiling_seconds`. Compare with
   * `manifest.timeout` to detect a capped declaration. Always emitted —
   * including for system agents, which do not expose `manifest`.
   */
  effective_timeout_seconds: number;
  /**
   * Whether the agent is ACTIVE in the space this detail was read from — the
   * placement row's `enabled` where the package is placed here, the
   * deployment's default where the space holds no row. Answered by the detail
   * itself so a page that has loaded the agent needs no second call to learn
   * whether it runs. Reading an agent never requires it to be active; `false`
   * is the state this page exists to repair, and it is why the execution
   * doors answer `404 agent_not_active_in_space` while this one answers 200.
   * The agents INDEX carries no such field: it lists the active set, so the
   * answer there would only ever be `true`.
   */
  active: boolean;
  /** `GET` only, `null` where the agent is not placed in the space read from; a summary read omits it where placed, a write's echo always. */
  availability?: PackageAvailability | null;
  /**
   * The spaces the caller reaches where the agent is active, as its row of the
   * org agent index names them: its home first when it is one of them, then in
   * the order of the space listing. Empty when it is active in none.
   */
  space_ids: string[];
  /** The spaces of `space_ids` where the caller may write the agent a first message; a dashboard session only. */
  message_space_ids?: string[];
  /** Readable placements, including those switched off. */
  read_space_ids: string[];
}

// --- Organization Package Types ---

export interface OrgPackageItem extends BasePackageListItem {
  /** The spaces of the index where the package is active, its home first when it is one of them, then in the order of the space listing. */
  space_ids: string[];
  /** Always a string — `getPackageDisplayName` falls back to the package id. */
  name: string;
  /** Always emitted by the org-package list/detail mappers. */
  description: string | null;
  /**
   * The manifest's `icon` — an Iconify id for the card the index page draws.
   * `null` when the manifest declares none. Read off the same rendered
   * manifest as `name` and `description`, so an index page needs no second
   * route to draw itself. Always emitted by the list mapper.
   */
  icon: string | null;
  /**
   * The manifest's `keywords`, `[]` when it declares none — what an index
   * page's search box matches on beyond the name and the description. Always
   * emitted by the list mapper.
   */
  keywords: string[];
  forked_from: string | null;
  created_by: string | null;
  /** Omitted when the creating user is unknown. */
  created_by_name?: string | null;
  createdAt: string;
  updatedAt: string;
  used_by_agents: number;
  auto_installed: boolean;
  /**
   * The space whose `<type>:write` governs this package
   * (`packages.home_space_id`) — emitted ONLY when the caller reaches that
   * space; `null` means a withheld home, or a system package, which the
   * platform ships into every space instead of housing in one. Always emitted
   * by the org-package mappers.
   */
  home_space_id: string | null;
  /**
   * Whether THIS caller holds the type's `write` in the home space — the exact
   * predicate the write routes enforce, computed server-side
   * (`homeWireForCaller`). Always emitted.
   */
  home_writable: boolean;
  /**
   * Whether THIS caller holds the type's `delete` in the home space — the exact
   * predicate `DELETE /api/packages/{type}/{scope}/{name}` enforces, from the
   * same computation. A field of its own because `<type>:delete` is an
   * INDEPENDENT permission string a custom space role may withhold while
   * granting `write`. Always emitted.
   */
  home_deletable: boolean;
  /**
   * Whether THIS caller holds the type's `share` in the home space — the
   * predicate the THREE `/shares` routes that change the audience enforce
   * (offer, list, revoke), from the same computation; activating an offered
   * package asks for no `share`. Always emitted.
   */
  home_shareable: boolean;
}

/**
 * A row of the integration INDEX (`GET /api/packages/integrations`): the
 * common row plus the two facts of the manifest's `source` the page splits and
 * labels its list by, so it draws itself without the manifest.
 */
export interface IntegrationIndexItem extends OrgPackageItem {
  /** The manifest's `source.kind`: a sandboxed server, a hosted MCP, or no MCP backing. */
  source_kind: "local" | "remote" | "none";
  /** `source.server` of a `local` integration — its runtime type and entry point. `null` otherwise. */
  server: { type: string; entry_point: string } | null;
  /** `false` for an integration that declares no `auths` (AFPS §7.2): it binds no connection. */
  authenticated: boolean;
}

// The detail endpoint does not emit the list-only `used_by_agents`, so it is
// dropped from the base via Omit (a sub-interface can't loosen a required
// field to optional). `keywords` goes the same way and for the mirror-image
// reason: it exists so an INDEX row can be searched without its manifest, and
// the detail ships `manifest` itself. `name` and `icon` stay, and mean what
// they mean on the index row: the package's identity, its DRAFT's for every
// reader, whichever `definition` the rest is projected from. A detail's `space_ids`
// may be empty (active in none of the spaces the caller reaches), an index
// row's never is.
export interface OrgPackageItemDetail extends Omit<OrgPackageItem, "used_by_agents" | "keywords"> {
  /**
   * WHICH definition `content`, `manifest` and every field projected from it
   * (`description`, `version`, `manifest_name`) were read from —
   * exactly the field `AgentDetail` carries, for exactly the same reason: a
   * caller who may WRITE the package reads their own working copy, everybody
   * else reads the latest published version, and nothing but this flag tells
   * the two apart on the wire.
   *
   * `definition: "draft"` with `home_writable: false` is the pair a reader
   * must act on: nothing is published yet, the page is showing the author's
   * work in progress, and the SPA says so instead of letting it pass for a
   * released definition.
   */
  definition: "draft" | "published";
  read_space_ids: string[];
  /** `GET` only, `null` where the package is not placed in the space read from; a write's echo omits it. */
  availability?: PackageAvailability | null;
  /**
   * Present but nullable — the `draft_content` column is nullable, and a
   * published projection reads the archive entry this type is authored around.
   */
  content: string | null;
  /**
   * Every package of the organization declaring this one, whatever its type (an agent, or a skill
   * declaring a skill or an integration), never itself. While one exists the deletion answers
   * `409 in_use`; the index's `used_by_agents` counts the agents among them.
   */
  dependents: { id: string; display_name: string; type: PackageType }[];
  manifest?: Record<string, unknown>;
  manifest_name?: string | null;
  version_count?: number;
  has_unarchived_changes?: boolean;
}

/**
 * `GET /api/packages/{scope}/{name}/home` — where a package lives, asked by id
 * alone: its type, its home, and the spaces this caller reads it from.
 *
 * The per-type detail answers only inside a space the package is placed in, and
 * only for the type in its path; a package homed in a personal space is
 * invisible from every team space it was never offered to. This is the one read
 * that needs neither, across every space the caller reaches.
 *
 * `home_*` are {@link OrgPackageItem}'s fields, from the same computation
 * (`homeWireForCaller`). `read_space_ids` are the spaces where the caller holds
 * the type's read AND the placement grants it (home or offer) — every such space
 * for a system package — the home first when it is one of them.
 */
export interface PackageHome {
  id: string;
  type: PackageType;
  home_space_id: string | null;
  home_writable: boolean;
  home_deletable: boolean;
  home_shareable: boolean;
  read_space_ids: string[];
}

/** `GET /api/packages/{type}/{scope}/{name}/versions/info`. */
export interface PackageVersionInfoResponse {
  latest_published_version: string | null;
  /** The draft manifest's `version`. */
  active_version: string | null;
}

// --- Token Usage Types ---

export type { TokenUsage };

// --- Package Version Types ---

interface PackageVersionInfo {
  id: number;
  version: string;
  integrity: string;
  artifact_size: number;
  createdAt: string;
}

/** Extended version info for list views (includes created_by). */
export interface VersionListItem extends Omit<PackageVersionInfo, "createdAt"> {
  created_by: string | null;
  createdAt: string | null;
}

/** Full version detail returned by the API. */
export interface VersionDetailResponse extends Omit<PackageVersionInfo, "createdAt"> {
  manifest: Record<string, unknown>;
  content?: string | null;
  createdAt: string | null;
  dist_tags: string[];
}

// --- Agent Memory Types ---

export type PersistenceActorType = "user" | "end_user" | "shared";

export interface AgentMemoryItem {
  id: number;
  content: string;
  runId: string | null;
  /** Actor scope of this memory row. `shared` = visible to all actors. */
  actor_type: PersistenceActorType;
  /** Actor identifier. NULL when `actor_type === "shared"`. */
  actor_id: string | null;
  /**
   * When true, this memory is rendered into the system prompt on every
   * run (working set). When false, it lives in the archive and is only
   * reachable via the `recall_memory` tool.
   */
  pinned?: boolean;
  createdAt: string | null;
  /** The space this row belongs to. */
  spaceId: string;
}

export interface AgentPinnedSlotItem {
  id: number;
  /**
   * Slot key (Letta-style label). The reserved key `"checkpoint"` is the
   * carry-over slot snapshotted onto runs.checkpoint; other keys (`"persona"`, `"goals"`, …) are
   * first-class named pinned blocks.
   */
  key: string;
  /** Slot content — agent-defined JSON or string. */
  content: unknown;
  /** Run that wrote the latest snapshot, if any. */
  runId: string | null;
  actor_type: PersistenceActorType;
  actor_id: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  /** The space this row belongs to. */
  spaceId: string;
}

// --- Org Model Types ---

/**
 * Canonical model-metadata fields shared across all three model shapes:
 * {@link CatalogModelEntry} (catalog defaults), {@link ModelDefinition}
 * (system-registry entry), and {@link OrgModelInfo} (wire shape).
 *
 * Capability surface uses the queryable split (`input` + `reasoning`) rather
 * than the catalog's flat `capabilities: string[]`, projected by
 * `resolveCatalogDefaults()` in `org-models.ts`.
 */
export interface ModelMetadata {
  label?: string;
  contextWindow?: number | null;
  maxTokens?: number | null;
  /** Input modalities this model supports (e.g. `["text", "image"]`). */
  input?: ModelInputModality[] | null;
  /** Whether the model exposes a reasoning/thinking mode. */
  reasoning?: boolean | null;
  /** Per-1M-token pricing in USD. */
  cost?: ModelCost | null;
}

export interface OrgModelInfo extends ModelMetadata {
  id: string;
  /** Normalized request controls; aliases expose a fixed inherit-only contract. */
  generation: ModelGenerationCapabilities | null;
  /** Always set — resolvers fall back to catalog label then modelId. */
  label: string;
  /**
   * Real binding fields. `null` for model aliases ({@link aliased} true) — the
   * GET projection strips the backing so a dashboard user never learns the
   * provider/endpoint/upstream id behind the alias. Always set otherwise.
   */
  apiShape: ModelApiShape | null;
  /**
   * The credential's provider id (e.g. `anthropic`, `claude-code`, `codex`).
   * Distinguishes subscription providers that share an `apiShape` with an
   * API-key provider (`claude-code` vs `anthropic`, both `anthropic-messages`)
   * — clients route them to the right proxy path. `null` for model aliases
   * (part of the stripped backing, same as {@link apiShape}).
   */
  providerId: string | null;
  /**
   * The provider's human display name resolved from the model-provider
   * registry by {@link providerId} (e.g. `OpenCode Go`, `OpenAI`). The single
   * authoritative label for grouping/badging a model by provider — `apiShape`
   * is ambiguous (OpenCode Go and OpenAI both use `openai-completions`), so
   * clients must NOT derive a provider label from it. `null` for model aliases
   * (part of the stripped backing) and for any row whose `providerId` has no
   * registry entry (custom providers).
   */
  provider_name: string | null;
  /**
   * Pi builtin provider key of {@link providerId}'s models (e.g. `moonshotai`
   * for `moonshot`) — the provider a client builds its Pi model under. `null`
   * for a gateway and for model aliases (part of the stripped backing).
   */
  pi_provider: string | null;
  /**
   * The Pi dialect of this model's registry record, for a client building its
   * own Pi model. `null` without a record and for model aliases.
   */
  pi_dialect: PiModelDialect | null;
  base_url: string | null;
  modelId: string | null;
  enabled: boolean;
  is_default: boolean;
  /**
   * True when the model's stored credential can no longer be used for
   * inference — flagged `needsReconnection` (revoked OAuth grant, BYOK key
   * rejected upstream repeatedly) or a stored blob that no longer decrypts. The model
   * is listed (so it can be inspected/detached/deleted) but must never be
   * selectable for inference. Always false for built-in/system models, which
   * read their key from the environment and have no stored blob.
   *
   * snake_case on purpose: mirrors {@link ModelProviderCredentialInfo.needs_reconnection}
   * and `IntegrationConnection.needs_reconnection` on the same wire.
   */
  needs_reconnection: boolean;
  /**
   * Model-alias flag (LLM-gateway alias pattern). When true, the `id` is a
   * public alias; user-facing surfaces strip the real binding (`modelId`,
   * `apiShape`, `base_url`, `config_id`, capabilities/cost). Clients render
   * an alias badge and never learn the backing model.
   */
  aliased: boolean;
  /**
   * Display icon key for the UI. A {@link PROVIDER_ICONS} key (e.g. `anthropic`,
   * `openai`) the client renders directly — decoupled from the backing
   * provider. Set deliberately on an alias (`SYSTEM_PROVIDER_KEYS` model entry)
   * so an aliased model can show an icon without exposing its hidden binding;
   * `null` means the client falls back to resolving the icon from the real
   * `apiShape`/`base_url` (non-aliased models) or shows a generic alias icon.
   */
  iconUrl: string | null;
  source: "built-in" | "custom";
  /**
   * The model configuration offering this model (`model_configs.id`); `null` for a
   * built-in model and for a model alias (it would name the backing provider).
   */
  config_id: string | null;
  /**
   * Who pays for a call to this model, as seen by the caller: `system` for a
   * built-in model, `org` when an organization connection of its configuration
   * serves it, `user` when the caller's own connection serves it, `null` when
   * none does (the spend is refused with `model_credential_required`). Never
   * `user` for a model alias.
   */
  billed_to: ModelPayer | null;
  created_by: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Aggregated UI view of a model provider credential — combines env-driven
 * `SYSTEM_PROVIDER_KEYS` (source: "built-in") with the unified
 * `model_provider_credentials` table (source: "custom"). Never carries
 * plaintext. The shape is produced by `listOrgModelProviderCredentials()` —
 * keep it in lock-step with the service.
 */
export interface ModelProviderCredentialInfo {
  id: string;
  label: string;
  /**
   * Protocol family + endpoint. Both `null` for a **built-in** credential
   * whose every backing model is a model alias: exposing the
   * endpoint host (e.g. `api.anthropic.com`) would reveal the hidden backing
   * provider to an org admin who can read credentials but did not configure
   * the env key. Custom credentials always carry them (the admin configured
   * the binding themselves).
   */
  apiShape: ModelApiShape | null;
  base_url: string | null;
  source: "built-in" | "custom";
  /** Auth mode of the underlying credential (matches the registry vocabulary). */
  authMode: "api_key" | "oauth2";
  /** Set when `authMode === "oauth2"`. Canonical providerId backing the connection. */
  providerId?: string | null;
  /** Surface email of the OAuth account (extracted from the access-token identity claim). UI shows it as transparency hint. */
  oauth_email?: string | null;
  /** True when the credential is dead (an OAuth `invalid_grant`, or undecryptable). */
  needs_reconnection?: boolean;
  needs_reconnection_cause?: CredentialDeathCause | null;
  needs_reconnection_at?: string | null;
  /** `user` for a personal credential (usable and editable by {@link owner_id} only); `org` for an organization or built-in one. */
  owner_type: ModelCredentialOwner;
  /** The owning member's user id for a personal credential; `null` for `org`. */
  owner_id: string | null;
  /** Display name of {@link owner_id}; `null` for `org`. */
  owner_name: string | null;
  /**
   * The actions the caller may take on this credential. Built-in: `test` to an org-credentials reader.
   * Organization: `edit` / `delete` / `test` to holders of the org write / delete / read permission.
   * Personal: `edit` to its owner (connect or org write), `delete` to its owner (connect) or an org
   * delete holder. `test` and, for OAuth, `reconnect` (to whoever may `edit` it) only while the
   * connection is of the side its configuration's `provided_by` names.
   */
  allowed_actions: ModelProviderCredentialAction[];
  /** The model configuration this connection serves; `null` for a built-in credential. */
  config_id: string | null;
  /**
   * Set aside by whoever may `edit` it: it serves no call, the next connection of its
   * configuration does, until it is resumed. Always `false` for a built-in credential.
   */
  suspended: boolean;
  /**
   * Position among the connections of its side (the organization's, or one member's own) that
   * serve now, in the order they are tried: 1 serves first. `null` for a suspended or dead
   * connection and for a built-in credential.
   */
  serving_rank: number | null;
  /** When it was set aside; `null` unless `suspended`. */
  suspended_at: string | null;
  /** The user who set it aside; `null` unless `suspended`, for a delegate, and once that user is deleted. */
  suspended_by: string | null;
  /**
   * The provider reported an exhausted quota: until `until`, the next connection of its
   * configuration that has quota serves instead, for every model (`connection`) or for some of
   * them (`model`, `until` being the latest of their times). It keeps its `serving_rank`. `null`
   * when no quota is known to be exhausted, on a connection that serves nothing (suspended, dead,
   * of the other side) and on a built-in credential.
   */
  quota_exhausted: { until: string; scope: "connection" | "model" } | null;
  /**
   * The models of its configuration this connection can serve (`servesModel`: a
   * subscription serves only its catalog's ids); `[]` for a built-in credential, a suspended
   * connection, and one of the side its configuration's `provided_by` does not name.
   */
  serves_model_ids: string[];
  created_by: string | null;
  createdAt: string;
  updatedAt: string;
}

/** The state of one side's connections of a model configuration (`ModelConfigInfo`). */
export type ModelConfigConnectionState = "active" | "needs_reconnection" | "suspended" | "none";

/** Which side's connections serve a configuration's models. */
export type { ModelConfigProvidedBy };

/**
 * A model configuration (`model_configs`): one catalog family of the organization, or one
 * endpoint of a gateway provider, with its connections and models.
 */
export interface ModelConfigInfo {
  id: string;
  /** The family's representative provider (`anthropic` serves Anthropic keys and Claude Code subscriptions). */
  providerId: string;
  provider_name: string | null;
  label: string;
  /** The endpoint of a gateway configuration; `null` for a catalog provider (its default endpoint). */
  base_url: string | null;
  /**
   * `organization`: its organization connections serve every caller, schedules and the default
   * model included. `members`: each member's own connection serves that member only, and nothing
   * serves a call no member pays for.
   */
  provided_by: ModelConfigProvidedBy;
  /** The providers whose connections fit this configuration, API keys first. */
  accepts: { providerId: string; displayName: string; authMode: "api_key" | "oauth2" }[];
  /** `active`: a live organization connection; `needs_reconnection`: only dead ones; `none`. */
  org_connection: ModelConfigConnectionState;
  /**
   * Distinct members holding at least one personal connection of it, whatever `provided_by` (on an
   * `organization` configuration they serve nothing); `null` unless the caller may read the
   * organization's credentials.
   */
  personal_connection_count: number | null;
  /**
   * The caller's own personal connections, as {@link org_connection} reads the organization's;
   * always `none` on an `organization` configuration, where a personal connection serves nothing.
   */
  own_connection: ModelConfigConnectionState;
  model_count: number;
  /**
   * Distinct agents a switched-on space placement pins on a model of it; `null` unless the caller
   * may read the organization's credentials.
   */
  pinned_agent_count: number | null;
  /**
   * Enabled schedules of an agent active in their space whose effective model (their override,
   * else their placement's pin, else the organization default) is a model of it; `null` unless the caller may read the
   * organization's credentials.
   */
  pinned_schedule_count: number | null;
  createdAt: string;
  updatedAt: string;
}

export type ModelProviderCredentialAction = "edit" | "delete" | "test" | "reconnect";

/**
 * Wire shape of `GET /api/model-provider-credentials/registry` — surfaces the
 * runtime `MODEL_PROVIDERS` registry to the UI so the model picker stays
 * data-driven (no hardcoded provider list client-side). Mirrors
 * {@link import("@appstrate/core/module").ModelProviderDefinition} with the
 * optional-fields normalised to nullable for wire clarity (and stripped of
 * the platform-internal `hooks` block).
 */
export interface ProviderRegistryEntry {
  providerId: string;
  displayName: string;
  iconUrl: string;
  description: string | null;
  docsUrl: string | null;
  apiShape: ModelApiShape;
  defaultBaseUrl: string;
  baseUrlOverridable: boolean;
  authMode: "api_key" | "oauth2";
  /**
   * The provider a configuration of this entry's family is stored under: the entry itself, or the
   * family's own provider for a connection that joins it (`claude-code` → `anthropic`).
   */
  configProviderId: string;
  /** Surface in the picker's "Featured" group. Module-supplied metadata. */
  featured: boolean;
  /** Models are searched live on the provider and any id is accepted, not only `models`. */
  live_model_search: boolean;
  models: ProviderRegistryModelEntry[];
}

/**
 * Single catalog entry — derived from Pi's pinned model registry
 * (`apps/api/src/services/model-catalog.ts`) and served verbatim by the
 * registry endpoint, which splices `id` back in and tags `featured`.
 */
export interface CatalogModelEntry {
  /** Human-readable label — the registry record's name. */
  label: string;
  contextWindow: number;
  /** Provider-defined ceiling for the response. Null when unpublished. */
  maxTokens: number | null;
  capabilities: readonly string[];
  /** Normalized generation controls derived from the registry record. */
  generation: ModelGenerationCapabilities;
  /** Per-1M-token pricing in USD; null when the registry prices the model at zero (unpriced). */
  cost: ModelCost | null;
}

/**
 * Wire shape of a single model in
 * `GET /api/model-provider-credentials/registry`. Surfaces the catalog
 * entry verbatim plus the provider-scoped `featured` flag (driven by
 * the provider's `featuredModels` whitelist) and the catalog id.
 */
export interface ProviderRegistryModelEntry extends CatalogModelEntry {
  id: string;
  /**
   * Surface in the picker's "Featured" group for this provider AND
   * auto-seed in `org_models` on first connection. Set when the model
   * id appears in the provider's `featuredModels` (see
   * `core-providers/index.ts` or any module's `modelProviders()`
   * contribution); the rest of the catalog falls under "All models".
   */
  featured: boolean;
  /**
   * Set on a model of a subscription (OAuth) provider that the live catalog
   * adds to the bundled registry: its request builds offline, but whether the
   * provider serves it to a subscription is not established. Absent otherwise.
   */
  subscription_unverified?: true;
}

// --- Connection Test Types ---

export interface TestResult {
  ok: boolean;
  latency: number;
  error?: string;
  message?: string;
  /** Upstream HTTP status when the provider answered at all — lets callers distinguish 429 (retry later) from 404 (model not served). */
  status?: number;
}

// --- API Key Types ---

export interface ApiKeyInfo {
  id: string;
  name: string;
  keyPrefix: string;
  scopes: string[];
  created_by: string | null;
  created_by_name?: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

// --- Space Types ---

/** Mirrored by an OpenAPI response schema and reached only by name — see
 * `OrganizationMember` above and `knip.config.ts`.
 *
 * @openapiMirror
 */
export interface SpaceInfo {
  id: string;
  name: string;
  /** `lucide:<name>` or `emoji:<one emoji>`; `null` when unset. */
  icon: string | null;
  /** A palette key (`@appstrate/core/appearance`); `null` = derived from the id. */
  color: string | null;
  isDefault: boolean;
  settings: { allowedRedirectDomains?: string[] };
  /** Who reaches the space without an explicit membership row (RBAC spec §3.1). */
  visibility: "open" | "closed" | "private";
  /** Preset the implicit members of an `open` space hold. */
  default_role: "admin" | "builder" | "operator" | "viewer";
  /**
   * Whether members may use the space's connections through the credential proxy outside a
   * run (REST without `X-Run-Id`, MCP `search` / `describe` of integration tools and
   * `call_integration_tool`). `false` closes that
   * door for every role; runs keep their connections. Always `true` on a personal space.
   */
  credential_proxy_open: boolean;
  /** Whether the caller's role in this space shows the Studio surface. */
  shows_studio: boolean;
  /**
   * Whether this is one member's personal space (RBAC spec §3.6). Reached by
   * its owner alone — organization owners and admins included — takes no other
   * members, always `private`, and only its name is editable. The owner is
   * deliberately NOT named on the wire.
   */
  personal: boolean;
  /**
   * When the owner of a personal space stopped being a member. Present only on
   * the owner/admin projection, the only one an orphaned personal space is
   * listed to.
   */
  orphaned_at?: string | null;
  /** Whether the caller may enter — a `closed` space is listed as `"none"`. */
  access: "member" | "none";
  /** The caller's role here, or `null` when they have none. */
  role: SpaceRoleNamedReference | null;
  /** The caller's effective permission set in this space, ceiling applied. */
  permissions: string[];
  created_by: string | null;
  createdAt: string;
  updatedAt: string;
}

/** What `POST /api/spaces/:id/sweep-now` did to an orphaned personal space. */
export interface SpaceSweepResult {
  object: "space_sweep";
  spaceId: string;
  /** Homed packages another space had placed: handed to the org catalogue. */
  rehomed_packages: number;
  /** Homed packages nothing else had placed: deleted. */
  deleted_packages: number;
}

/** One row of `GET /api/spaces/:id/members` — who reaches the space, and how. */
export interface SpaceMember {
  object: "space_member";
  userId: string;
  name: string | null;
  email: string | null;
  org_role: OrgRole;
  /** Explicit row, org role (owner/admin), or the open space's default. */
  source: "explicit" | "org_role" | "open_space";
  role: SpaceRoleNamedReference | null;
  /** When the explicit row was written; null for an implicit member. */
  createdAt: string | null;
}

/** Mirrored by an OpenAPI response schema and reached only by name — see
 * `OrganizationMember` above and `knip.config.ts`.
 *
 * @openapiMirror
 */
export interface SpacePackage {
  packageId: string;
  generation: ModelGenerationSettings | null;
  modelId: string | null;
  /** The run size chosen here; `null` inherits the organization's level, else the default size. */
  run_size: RunSize | null;
  /** Whether the space RUNS it. The row and its settings survive a `false`. */
  enabled: boolean;
  /**
   * When the placement row was created. `installed_at` is the COLUMN's name and
   * predates the activation vocabulary; it is kept on the wire because renaming
   * a published field breaks every consumer reading it, which is a cost the
   * rename buys nothing against. (The `integrations:install` permission strings
   * are kept for a different reason — those really are rows, in `space_roles`
   * and in every API key's scopes.)
   */
  installed_at: string;
  updatedAt: string;
  package_type: string;
  package_source: string;
  draft_manifest: Record<string, unknown> | null;
}

/**
 * Per-space resolved run-config returned by
 * `GET /api/spaces/{id}/packages/{scope}/{name}/run-config`.
 * Single source of truth for both the dashboard's per-space agent run and
 * the CLI's `appstrate run @scope/agent` invocation — keeping them in
 * lockstep prevents UI ↔ CLI drift on model / generation settings.
 * It carries no VERSION: which bytes run is the launch selector's business,
 * not the placement's.
 *
 * `input` carries the per-space stored input layer, because
 * `appstrate run @scope/agent --local` fetches the bundle and executes it on
 * the caller's machine: there is no server-side resolution on that path, so
 * without these members the local run would apply author defaults only and
 * silently ignore both the editor's values and its locks. Layers 3-4
 * (schedule values, caller input) stay server-owned — only what
 * `space_packages` stores is published here.
 */
export interface ResolvedRunConfig {
  generation: ModelGenerationSettings | null;
  modelId: string | null;
  /** The run size a launch gets: the one in force, held under the instance's ceiling. */
  run_size: RunSize;
  /**
   * `space_packages.input_settings` — layer 2 of the input resolution
   * (`@appstrate/core/input-resolution`), on the wire under the same
   * `{ values, locked_fields }` pair `PUT /api/agents/{scope}/{name}/input-settings`
   * reads and writes.
   */
  input: {
    /** Editor-set values, partial by design. */
    values: Record<string, unknown>;
    /** Fields the editor froze — a launch may not set them. */
    locked_fields: string[];
  };
}

// --- End-User Types ---

export interface EndUserInfo {
  id: string;
  object: "end_user";
  spaceId: string;
  name: string | null;
  email: string | null;
  externalId: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
}

// --- OIDC Module — per-space auth config view types ---
//
// These OIDC-module-owned wire types live in ./oidc.ts (the frontend cannot
// cross the module boundary to import from the API). Re-exported here so
// existing importers keep working.

export type { SocialProviderId, SmtpConfigView, SocialProviderView } from "./oidc.ts";

// --- Realtime SSE event schemas (shared server↔client source of truth) ---
//
// Zod schemas + inferred types for every typed SSE frame, validated on emit
// (apps/api/src/services/realtime.ts) and on receipt (apps/web realtime hooks).
export {
  runUpdateEventSchema,
  runMetricEventSchema,
  connectionUpdateEventSchema,
  chatSessionUpdateEventSchema,
  resourceChangeEventSchema,
  requestDoneEventSchema,
  REALTIME_EVENT_SCHEMAS,
  RESOURCE_TYPES,
  runUpdateToRunPatch,
} from "./realtime-events.ts";
export type {
  RunMetricEvent,
  RunUpdateEvent,
  RealtimeEvent,
  ResourceType,
  ResourceChangeEvent,
} from "./realtime-events.ts";
