// SPDX-License-Identifier: Apache-2.0

/**
 * Connection requests: a space governor asks members to connect an integration auth, with a scope
 * set as the expected permissions. A recipient's answer is stored: `declined_at`, or `fulfilled_at`
 * with the connection that covered the request (`services/connection-requests.ts`).
 */

import { pgTable, text, uuid, timestamp, index, foreignKey, primaryKey } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { user } from "./auth.ts";
import { integrationConnections } from "./integrations.ts";
import { organizations } from "./organizations.ts";
import { spaces } from "./spaces.ts";
import { packages } from "./packages.ts";
import { integrationScopeSets } from "./integration-scope-sets.ts";

export const connectionRequests = pgTable(
  "connection_requests",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    spaceId: text("space_id").notNull(),
    packageId: text("package_id")
      .notNull()
      .references(() => packages.id, { onDelete: "cascade" }),
    authKey: text("auth_key").notNull(),
    // The request references the set: editing it changes what the request expects.
    scopeSetId: uuid("scope_set_id")
      .notNull()
      .references(() => integrationScopeSets.id, { onDelete: "cascade" }),
    message: text("message"),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    foreignKey({
      name: "connection_requests_space_org_fk",
      columns: [table.spaceId, table.orgId],
      foreignColumns: [spaces.id, spaces.orgId],
    }).onDelete("cascade"),
    // The space's list, narrowed by integration; also backs the org and space FK cascades.
    index("idx_connection_requests_list").on(table.orgId, table.spaceId, table.packageId),
    // FK cascade on package delete.
    index("idx_connection_requests_package").on(table.packageId),
    // FK cascade on scope set delete.
    index("idx_connection_requests_scope_set").on(table.scopeSetId),
    // FK SET NULL on user delete.
    index("idx_connection_requests_created_by")
      .on(table.createdBy)
      .where(sql`${table.createdBy} IS NOT NULL`),
  ],
);

export const connectionRequestRecipients = pgTable(
  "connection_request_recipients",
  {
    requestId: uuid("request_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    declinedAt: timestamp("declined_at", { withTimezone: true }),
    // Set when one of the recipient's connections covered the request, even after a decline.
    fulfilledAt: timestamp("fulfilled_at", { withTimezone: true }),
    // The covering connection; null once it is deleted (`fulfilledAt` stays).
    fulfilledConnectionId: uuid("fulfilled_connection_id"),
  },
  (table) => [
    primaryKey({ columns: [table.requestId, table.userId] }),
    // Named: the derived name overflows Postgres' 63-byte identifier limit.
    foreignKey({
      name: "connection_request_recipients_request_fk",
      columns: [table.requestId],
      foreignColumns: [connectionRequests.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "connection_request_recipients_fulfilled_connection_fk",
      columns: [table.fulfilledConnectionId],
      foreignColumns: [integrationConnections.id],
    }).onDelete("set null"),
    // The recipient's own requests, and the FK cascade on user delete.
    index("idx_connection_request_recipients_user").on(table.userId),
    // FK SET NULL on connection delete.
    index("idx_connection_request_recipients_connection")
      .on(table.fulfilledConnectionId)
      .where(sql`${table.fulfilledConnectionId} IS NOT NULL`),
  ],
);
