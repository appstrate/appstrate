// SPDX-License-Identifier: Apache-2.0

import {
  pgTable,
  text,
  uuid,
  timestamp,
  jsonb,
  index,
  uniqueIndex,
  check,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import type { ModelErrorCategory, ModelErrorReason } from "@appstrate/core/model-error";
import type { RunStatus } from "@appstrate/core/run-status";
import type { CredentialDeathCause } from "@appstrate/core/sidecar-types";
import { organizations } from "./organizations.ts";
import { spaces } from "./spaces.ts";
import { runs } from "./runs.ts";

/**
 * In-app notifications — one row per recipient (fan-out on write).
 *
 * The bell's feed: what needs the recipient's attention (a failed run, a
 * message from an agent, a dead connection), decided when the row is written. A run's read
 * state is `run_reads`, whether or not the run was notified.
 *
 * The recipient is modelled as a single polymorphic pair
 * (`recipientType` + `recipientId`) — the same shape as the `Actor`
 * abstraction (`@appstrate/connect`: `{ type: "user" | "end_user", id }`).
 * Storing the actor undistorted (rather than projecting it onto two
 * nullable `{userId, endUserId}` columns the way `runs` does) keeps the
 * recipient a single indexable tuple: one feed index instead of an
 * OR-across-two-columns bitmap, one dedup index instead of two, and no XOR
 * CHECK. It also extends to future recipient kinds (team, org, system) by
 * adding a `recipientType` value — no schema change.
 *
 * Trade-off: `recipientId` cannot carry a foreign key (it points at two
 * tables), so there is no per-recipient `ON DELETE CASCADE`. The `orgId` /
 * `spaceId` FKs still cascade (deleting an org/space drops its
 * notifications); the narrower "delete one user/end-user but keep the space"
 * case is handled by explicit cleanup at the deletion sites
 * (`deleteEndUser`, org member removal). This is the standard polymorphic
 * recipient posture — dedicated notification systems (Knock, Novu) treat
 * the recipient as an opaque external id, not a joined row.
 *
 * `type` + `runId` play the standard `entity_type` / `entity_id` roles so
 * the table extends to non-run notifications (invitations, billing): a new
 * kind is one entry in `notificationTypeValues` + `NotificationPayloads` and
 * a migration re-stating the `notifications_type_valid` CHECK. `payload`
 * carries the few fields the bell needs to render without a join.
 */
/** The notification kinds — `notifications.type`, held by the CHECK below. */
export const notificationTypeValues = [
  "run_failed",
  "agent_message",
  "credential_needs_reconnection",
  "integration_tools_review",
  "connection_scopes_requested",
  "connection_requested",
] as const;
export type NotificationType = (typeof notificationTypeValues)[number];

/**
 * The run statuses that reach the bell: a finished run is notified only when it
 * needs its recipient's attention. Any other finished run is only unread
 * (`run_reads`).
 */
export const runAlertStatusValues = ["failed", "timeout"] as const satisfies readonly RunStatus[];
export type RunAlertStatus = (typeof runAlertStatusValues)[number];

/**
 * The render-without-join payload of each kind. `agent_name` is the name stamped
 * on the run (`runs.agent_name`): what the bell shows for an agent the
 * recipient's list no longer holds (switched off in the space, deleted).
 */
export interface NotificationPayloads {
  run_failed: {
    packageId: string | null;
    agent_name: string | null;
    status: RunAlertStatus;
    /** `runs.error`, cut. This field and the ones below are absent when not recorded. */
    error?: string | null;
    /** The run's `model_error` as the API serves it, its message cut. */
    model_error?: {
      reason?: ModelErrorReason;
      category: ModelErrorCategory;
      retryable: boolean;
      status: number | null;
      message: string | null;
    } | null;
    /** How many failures of the agent this notice stands for; the rest describes the latest. */
    failures?: number;
    first_failed_at?: string;
  };
  /** Sent by the agent of `runId` from inside the run (the `notify` tool). */
  agent_message: {
    packageId: string | null;
    agent_name: string | null;
    title: string;
    message: string;
  };
  /**
   * A credential of the recipient died. Integration connections only for now: a model-provider
   * credential has no recipient decided yet (#1310), so it reaches the event and webhook alone.
   */
  credential_needs_reconnection: {
    packageId: string;
    /** The integration's display name stamped at write time. */
    integration_name: string;
    label: string;
    cause: CredentialDeathCause;
    /** The dead connection; absent on rows written before it was stamped. */
    connection_id?: string;
  };
  /** A remote integration's server offers tools the organization has not decided on yet. */
  integration_tools_review: {
    packageId: string;
    /** The integration's display name stamped at write time. */
    integration_name: string;
    /** The first tools pending at write time, sorted; absent, with the count, when not recorded. */
    tools?: string[];
    tools_count?: number;
  };
  /** A server asked one of the recipient's connections for scopes it does not hold (step-up). */
  connection_scopes_requested: {
    packageId: string;
    /** The integration's display name stamped at write time. */
    integration_name: string;
    connection_id: string;
    label: string;
  };
  /** A space governor asked the recipient to connect an integration with a scope set. */
  connection_requested: {
    packageId: string;
    /** The integration's display name stamped at write time. */
    integration_name: string;
    request_id: string;
    auth_key: string;
    scope_set_id: string;
    /** The scope set's name stamped at write time. */
    scope_set_name: string;
    requested_by_name: string;
  };
}

export const notifications = pgTable(
  "notifications",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    // Same space-scoping as runs. NOT NULL: every notification is space-scoped
    // (the `scopedWhere` reader always filters `space_id = ?`, so a NULL
    // would be unreachable). A future org-global notification type would need
    // both a nullable column and a scopedWhere change — deferred until it
    // exists (YAGNI) rather than shipping an unqueryable NULL today.
    spaceId: text("space_id")
      .notNull()
      .references(() => spaces.id, {
        onDelete: "cascade",
      }),
    // Recipient — polymorphic. `recipientType` is the actor kind,
    // `recipientId` the actor id. Mirrors the `package_persistence`
    // convention: `text` + a TS union (the `Actor` kinds) for compile-time
    // safety + a CHECK for DB integrity — NOT a pgEnum, which the codebase
    // reserves for closed-set semantics (roles, statuses) and which would
    // need an ALTER TYPE to add a kind. No FK: the id spans two tables;
    // cleanup is explicit at the deletion sites.
    recipientType: text("recipient_type").notNull().$type<"user" | "end_user">(),
    recipientId: text("recipient_id").notNull(),
    // text + CHECK, not a pgEnum: a kind is added without an ALTER TYPE.
    type: text("type").notNull().$type<NotificationType>(),
    // Originating entity (the run, for "run_failed"). Null for types
    // that have no run. `runs.id` is a text (`run_`-prefixed) id, so this
    // is text too. ON DELETE CASCADE: deleting a run drops its notifications.
    runId: text("run_id").references(() => runs.id, { onDelete: "cascade" }),
    // Render-without-join payload, shaped by `type` (`NotificationPayloads`).
    payload: jsonb("payload").$type<NotificationPayloads[NotificationType]>(),
    readAt: timestamp("read_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // The unread rows of a recipient, per space: the unread count and the unread
    // list, the few rows of the latter sorted after the seek. Partial, so it holds
    // only what is still unread. The recipient is one (type, id) tuple, so this is
    // a single composite seek per space — no bitmap-OR.
    index("idx_notifications_unread")
      .on(
        table.orgId,
        table.spaceId,
        table.recipientType,
        table.recipientId,
        table.createdAt.desc(),
        table.id.desc(),
      )
      .where(sql`${table.readAt} IS NULL`),
    // Backs the run_id FK ON DELETE CASCADE + by-run lookups
    // (`markRunRead`: opening a run reads its failure notice).
    index("idx_notifications_run").on(table.runId),
    // One recipient's rows, read or not, newest first: a page of the full
    // history is a range scan that stops at its limit. No `space_id`: the
    // history spans spaces, and a column between the recipient and `created_at`
    // would break the order; the spaces outside the reach are filtered out.
    //
    // NULLS FIRST is what `ORDER BY … DESC` means in Postgres. Drizzle's
    // `desc()` alone writes NULLS LAST, an order the planner never matches to
    // that ORDER BY, even on NOT NULL columns.
    //
    // The two delete-by-recipient callers seek on the first three columns:
    // member removal (`services/organizations.ts`) and end-user deletion
    // (`services/end-users.ts`), whose rows are all in the end-user's one space.
    // The partial index above cannot serve them: they remove read rows too.
    // Without this one, both scan the whole table inside a transaction holding
    // the member / end-user row lock.
    index("idx_notifications_feed").on(
      table.orgId,
      table.recipientType,
      table.recipientId,
      table.createdAt.desc().nullsFirst(),
      table.id.desc().nullsFirst(),
    ),
    // Space-LEADING, single column (migration 0055). `space_id` is the FK
    // target of `ON DELETE CASCADE`, and Postgres indexes only the REFERENCED
    // side of a foreign key — so `DELETE FROM spaces WHERE id = ?`
    // (`services/spaces.ts`) had to seq-scan this whole table to find the rows
    // to cascade. Neither index above can serve it: `idx_notifications_unread`
    // is partial on `read_at IS NULL` (the cascade removes read rows too) and
    // both are org-LEADING, while the cascade's only qual is `space_id`.
    //
    // That scan would run inside the transaction that already took `FOR UPDATE`
    // on the organizations row, so its duration is lock hold time, not just a
    // slow statement.
    //
    // One column, not a composite: the cascade states `space_id` and nothing
    // else, and every other read path here is already org-leading.
    index("idx_notifications_space").on(table.spaceId),
    // At most one notification of a given type per (run, recipient): the rule of
    // `agent_message`, an agent's `notify` reaching each recipient once per run.
    // `run_failed` does not rely on it: its `run_id` moves to the latest failure,
    // and what counts a run once is its new `run_reads` row (`writeRunFinished`).
    uniqueIndex("uq_notifications_run_recipient_type")
      .on(table.runId, table.recipientType, table.recipientId, table.type)
      .where(sql`${table.runId} IS NOT NULL`),
    // One unread failure notice per (recipient, space, agent), counting its failures. Only the rows
    // that carry a count: several written without one may be unread for one agent, and an index
    // over them could not be created before they were rewritten.
    // A run without an agent groups with nothing: NULLs are distinct here.
    uniqueIndex("uq_notifications_run_failed_unread")
      .on(
        table.recipientType,
        table.recipientId,
        table.spaceId,
        sql`(${table.payload}->>'packageId')`,
      )
      .where(
        sql`${table.type} = 'run_failed' AND ${table.readAt} IS NULL AND ${table.payload}->>'failures' IS NOT NULL`,
      ),
    // One unread tools-review notice per (organization, recipient, integration): each organization
    // decides an integration's tools, a system one's included, and a catalog that keeps changing
    // refreshes the row, never stacks one.
    uniqueIndex("uq_notifications_tools_review_unread")
      .on(
        table.orgId,
        table.recipientType,
        table.recipientId,
        sql`(${table.payload}->>'packageId')`,
      )
      .where(sql`${table.type} = 'integration_tools_review' AND ${table.readAt} IS NULL`),
    // One unread step-up notice per (recipient, connection): a server that keeps asking does not
    // stack rows; the connection's row lists what it asked for.
    uniqueIndex("uq_notifications_scopes_requested_unread")
      .on(table.recipientType, table.recipientId, sql`(${table.payload}->>'connection_id')`)
      .where(sql`${table.type} = 'connection_scopes_requested' AND ${table.readAt} IS NULL`),
    // One unread death notice per (recipient, connection): read when the connection is reconnected.
    uniqueIndex("uq_notifications_credential_dead_unread")
      .on(table.recipientType, table.recipientId, sql`(${table.payload}->>'connection_id')`)
      .where(sql`${table.type} = 'credential_needs_reconnection' AND ${table.readAt} IS NULL`),
    // One unread connection-request notice per (recipient, request).
    uniqueIndex("uq_notifications_connection_requested_unread")
      .on(table.recipientType, table.recipientId, sql`(${table.payload}->>'request_id')`)
      .where(sql`${table.type} = 'connection_requested' AND ${table.readAt} IS NULL`),
    // DB-level guard mirroring the `$type` union above and the
    // `pkp_actor_type_valid` CHECK on `package_persistence`. A raw insert with
    // an unknown recipient kind is rejected (the TS union only guards the ORM
    // path).
    check("notifications_recipient_type_valid", sql`recipient_type IN ('user', 'end_user')`),
    check(
      "notifications_type_valid",
      sql`type IN (${sql.raw(notificationTypeValues.map((v) => `'${v}'`).join(", "))})`,
    ),
  ],
);
