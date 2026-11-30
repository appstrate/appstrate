// SPDX-License-Identifier: Apache-2.0

/**
 * What a remote integration's tool catalog looked like when last listed, and what was decided about
 * it: the snapshot (one per integration target), the approvals of a tool's definition and the
 * blocks, each set for one space or for the whole organization.
 */

import {
  pgTable,
  text,
  uuid,
  boolean,
  timestamp,
  jsonb,
  index,
  unique,
  foreignKey,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { user } from "./auth.ts";
import { organizations } from "./organizations.ts";
import { spaces } from "./spaces.ts";
import { packages } from "./packages.ts";
import { integrationConnections } from "./integrations.ts";

/** A tool descriptor as the upstream server listed it (name, description, input schema, …). */
export type ToolDefinition = Record<string, unknown>;

/** One tool of a snapshot. `definition` is null once the catalog outgrows its size cap. */
export interface ToolSnapshotEntry {
  name: string;
  fingerprint: string;
  first_seen_at: string;
  changed_at: string | null;
  definition: ToolDefinition | null;
}

/**
 * The last listing of one integration's tools: per connection when the upstream is authenticated,
 * one row with a NULL `connection_id` otherwise. A truncated listing keeps the tools it did not
 * return; a full one replaces the set.
 */
export const integrationToolSnapshots = pgTable(
  "integration_tool_snapshots",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    packageId: text("package_id")
      .notNull()
      .references(() => packages.id, { onDelete: "cascade" }),
    connectionId: uuid("connection_id"),
    listedAt: timestamp("listed_at", { withTimezone: true }).defaultNow().notNull(),
    truncated: boolean("truncated").notNull().default(false),
    tools: jsonb("tools").$type<ToolSnapshotEntry[]>().notNull().default([]),
  },
  (table) => [
    unique("uq_integration_tool_snapshots_target")
      .on(table.orgId, table.packageId, table.connectionId)
      .nullsNotDistinct(),
    // Composite so a snapshot can only point at a connection of its own organization; MATCH SIMPLE
    // leaves the unauthenticated row (NULL connection) unconstrained.
    foreignKey({
      name: "integration_tool_snapshots_connection_org_fk",
      columns: [table.connectionId, table.orgId],
      foreignColumns: [integrationConnections.id, integrationConnections.orgId],
    }).onDelete("cascade"),
    // FK cascade on connection delete.
    index("idx_integration_tool_snapshots_connection")
      .on(table.connectionId)
      .where(sql`${table.connectionId} IS NOT NULL`),
    // FK cascade on package delete (the target index above leads with org_id).
    index("idx_integration_tool_snapshots_package").on(table.packageId),
  ],
);

/**
 * An approval of one tool definition, for one space or (`space_id` NULL) every space of the
 * organization. Several fingerprints per tool coexist (two instances behind a templated URL each
 * have their own definition approved).
 */
export const integrationToolApprovals = pgTable(
  "integration_tool_approvals",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    spaceId: text("space_id"),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    packageId: text("package_id")
      .notNull()
      .references(() => packages.id, { onDelete: "cascade" }),
    toolName: text("tool_name").notNull(),
    fingerprint: text("fingerprint").notNull(),
    definition: jsonb("definition").$type<ToolDefinition>().notNull(),
    approvedBy: text("approved_by").references(() => user.id, { onDelete: "set null" }),
    approvedAt: timestamp("approved_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // MATCH SIMPLE: an organization row (NULL space) is held by the org FK alone.
    foreignKey({
      name: "integration_tool_approvals_space_org_fk",
      columns: [table.spaceId, table.orgId],
      foreignColumns: [spaces.id, spaces.orgId],
    }).onDelete("cascade"),
    unique("uq_integration_tool_approvals")
      .on(table.orgId, table.spaceId, table.packageId, table.toolName, table.fingerprint)
      .nullsNotDistinct(),
    // FK cascade on package delete (the unique constraint above leads with org_id).
    index("idx_integration_tool_approvals_package").on(table.packageId),
    // FK SET NULL on user delete.
    index("idx_integration_tool_approvals_approved_by")
      .on(table.approvedBy)
      .where(sql`${table.approvedBy} IS NOT NULL`),
  ],
);

/** A tool refused whatever its definition, in one space or (`space_id` NULL) in every space of the organization. */
export const integrationToolBlocks = pgTable(
  "integration_tool_blocks",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    spaceId: text("space_id"),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    packageId: text("package_id")
      .notNull()
      .references(() => packages.id, { onDelete: "cascade" }),
    toolName: text("tool_name").notNull(),
    blockedBy: text("blocked_by").references(() => user.id, { onDelete: "set null" }),
    blockedAt: timestamp("blocked_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // MATCH SIMPLE: an organization row (NULL space) is held by the org FK alone.
    foreignKey({
      name: "integration_tool_blocks_space_org_fk",
      columns: [table.spaceId, table.orgId],
      foreignColumns: [spaces.id, spaces.orgId],
    }).onDelete("cascade"),
    unique("uq_integration_tool_blocks")
      .on(table.orgId, table.spaceId, table.packageId, table.toolName)
      .nullsNotDistinct(),
    // FK cascade on package delete (the unique constraint above leads with org_id).
    index("idx_integration_tool_blocks_package").on(table.packageId),
    // FK SET NULL on user delete.
    index("idx_integration_tool_blocks_blocked_by")
      .on(table.blockedBy)
      .where(sql`${table.blockedBy} IS NOT NULL`),
  ],
);
