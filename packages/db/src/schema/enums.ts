// SPDX-License-Identifier: Apache-2.0

/**
 * Co-located Drizzle `pgEnum` + Zod `z.enum` definitions. Each value
 * list is declared once as a `const` tuple and re-used for both —
 * adding a value updates the DB enum, the Zod validator, and the
 * inferred TS union in lockstep.
 *
 * Only `zFilePurposeEnum` still exists as a Zod validator, because
 * `routes/files.ts` actually parses with it. Eight sibling `z*Enum`
 * validators used to live here under a header telling route handlers to import
 * them instead of redeclaring literal arrays inline — in the years since, not
 * one route ever did, and they had zero consumers across all four repos. The
 * `*Values` tuples below are the real shared surface; a type union derives from
 * a tuple directly (`(typeof xValues)[number]`) without a Zod object in
 * between. Add a `z*Enum` here when a route genuinely needs to parse the value,
 * not pre-emptively.
 */

import { z } from "zod";
import { pgEnum } from "drizzle-orm/pg-core";
import { ORG_ROLES } from "@appstrate/core/permissions";
import { runStatusValues } from "@appstrate/core/run-status";
import { MODEL_PAYERS } from "@appstrate/core/model-payer";

/**
 * The `org_role` pg enum IS `ORG_ROLES` from `@appstrate/core/permissions` —
 * one tuple, so there is no mirror to keep in step and no parity assertion to
 * write. `spaces.ts` already imports core in this same schema graph, so the
 * import costs drizzle-kit nothing new.
 */
export const orgRoleValues = ORG_ROLES;
export const orgRoleEnum = pgEnum("org_role", orgRoleValues);
export type OrgRole = (typeof orgRoleValues)[number];

/**
 * Run statuses are the one enum whose literals live OUTSIDE this file, in the
 * import-free `@appstrate/core/run-status`, so the DB enum cannot drift from
 * what the client ships.
 */
export const runStatusEnum = pgEnum("run_status", runStatusValues);

export const invitationStatusValues = [
  "pending",
  "accepted",
  "expired",
  "cancelled",
  "declined",
] as const;
export const invitationStatusEnum = pgEnum("invitation_status", invitationStatusValues);

export const packageTypeValues = ["agent", "skill", "integration"] as const;
export const packageTypeEnum = pgEnum("package_type", packageTypeValues);
export type PackageType = (typeof packageTypeValues)[number];

/**
 * The sizes a run's workload comes in. A text column held by a CHECK
 * (`space_packages_run_size_valid`), not a Postgres enum: the allocation behind
 * each size is platform configuration (`apps/api/src/services/run-limits.ts`),
 * not data.
 */
export const RUN_SIZES = ["s", "m", "l", "xl"] as const;
export type RunSize = (typeof RUN_SIZES)[number];

export const packageSourceValues = ["local", "system"] as const;
export const packageSourceEnum = pgEnum("package_source", packageSourceValues);

/**
 * Which personal spaces an offer to the organization reaches
 * (`org_package_offers.personal_spaces`): `none`, `admins` (those whose owner is an owner or admin
 * of the organization) or `all`. A text column guarded by a CHECK, not a `pgEnum`.
 */
export const offerPersonalSpacesValues = ["none", "admins", "all"] as const;
export type OfferPersonalSpaces = (typeof offerPersonalSpacesValues)[number];

/**
 * Which personal spaces an integration OAuth client reaches
 * (`integration_oauth_clients.personal_spaces`): `none` or `all`. A text column guarded by a CHECK.
 */
export const oauthClientPersonalSpacesValues = ["none", "all"] as const;
export type OAuthClientPersonalSpaces = (typeof oauthClientPersonalSpacesValues)[number];

/**
 * Source discriminator for `llm_usage` rows. Each source has its own
 * dedup key: `proxy` rows dedup on `request_id`, `runner` rows dedup on
 * `(run_id, sequence)`.
 */
export const llmUsageSourceValues = ["proxy", "runner"] as const;
export const llmUsageSourceEnum = pgEnum("llm_usage_source", llmUsageSourceValues);

/**
 * Whose credential reaches the upstream provider — `MODEL_PAYERS`. Attribution only.
 */
export const credentialSourceEnum = pgEnum("credential_source", MODEL_PAYERS);

/**
 * Distinguishes WHO controls the runner process — `platform` for
 * platform-managed Pi containers, `remote` for caller-managed runners
 * (CLI, GitHub Action, self-hosted). Closed set: every event-ingestion
 * code path branches on it, so adding a value is intentional.
 */
export const runOriginValues = ["platform", "remote"] as const;
export const runOriginEnum = pgEnum("run_origin", runOriginValues);

/**
 * Which component reaches the model vendor for a platform run's inference —
 * `proxy` for the platform LLM proxy (which then writes the run's ledger rows),
 * `sidecar` for the run's own sidecar holding an OAuth subscription token.
 */
export const inferenceRouteValues = ["proxy", "sidecar"] as const;
export const inferenceRouteEnum = pgEnum("inference_route", inferenceRouteValues);
export type InferenceRoute = (typeof inferenceRouteValues)[number];

/** The system act that disabled a `package_schedules` row; a person's pause leaves it NULL. */
export const scheduleDisabledReasonValues = [
  "actor_invalid",
  "actor_left_org",
  "connection_deleted",
  "connection_unshared",
  "connection_set_unnamed",
  "connection_choice_invalid",
  "package_removed",
] as const;
export const scheduleDisabledReasonEnum = pgEnum(
  "schedule_disabled_reason",
  scheduleDisabledReasonValues,
);
export type ScheduleDisabledReason = (typeof scheduleDisabledReasonValues)[number];

/**
 * What a `files` row is: `user_upload` (a staged upload materialized into
 * durable storage when consumed by a run/chat session) or `agent_output` (a
 * deliverable an agent published from a run). Drives the `downloadable`
 * derivation — an agent output is served to any actor who can read the
 * container, a user upload only to its own creator.
 */
export const filePurposeValues = ["user_upload", "agent_output"] as const;
export const filePurposeEnum = pgEnum("file_purpose", filePurposeValues);
export const zFilePurposeEnum = z.enum(filePurposeValues);
export type FilePurpose = z.infer<typeof zFilePurposeEnum>;
