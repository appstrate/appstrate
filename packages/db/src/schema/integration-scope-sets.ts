// SPDX-License-Identifier: Apache-2.0

/**
 * Scope sets: a named list of OAuth scopes of one auth of one integration, defined for the whole
 * organization. A suggestion offered by the connect dialog, never a ceiling.
 */

import { pgTable, text, uuid, timestamp, index, unique } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { user } from "./auth.ts";
import { organizations } from "./organizations.ts";
import { packages } from "./packages.ts";

export const integrationScopeSets = pgTable(
  "integration_scope_sets",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    packageId: text("package_id")
      .notNull()
      .references(() => packages.id, { onDelete: "cascade" }),
    authKey: text("auth_key").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    scopes: text("scopes").array().notNull(),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique("uq_integration_scope_sets_name").on(
      table.orgId,
      table.packageId,
      table.authKey,
      table.name,
    ),
    // FK cascade on package delete (the unique constraint above leads with org_id).
    index("idx_integration_scope_sets_package").on(table.packageId),
    // FK SET NULL on user delete.
    index("idx_integration_scope_sets_created_by")
      .on(table.createdBy)
      .where(sql`${table.createdBy} IS NOT NULL`),
  ],
);
