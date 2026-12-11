// SPDX-License-Identifier: Apache-2.0

/**
 * Per-(space, integration) default connection SET — the space-wide baseline
 * the resolver uses for EVERY agent that consumes the integration, unless a
 * more specific layer overrides it.
 *
 * This is the cross-agent governance primitive that `integration_pins` is
 * not: a pin is keyed per `(agent, integration)`, so forcing a connection
 * across N agents meant N pin rows. A space default is keyed per
 * `(space, integration)` — one row covers every agent.
 *
 * `enforce` discriminates the two governance strengths:
 *
 *   - `enforce = false` — **soft default**. Sits just above the
 *     accessible-connections fallback: it kills the `must_choose` ambiguity
 *     for the common case while still letting a member express a personal
 *     preference (a member pin wins over a soft default).
 *
 *   - `enforce = true` — **space-wide force**. Sits just below the per-agent
 *     admin pin: it locks the choice for every actor on every agent,
 *     beating the launch override (run or schedule) and member pins. A per-agent admin pin
 *     still wins (the agent-specific exception).
 *
 * Resolver cascade: see `apps/api/src/services/integration-connection-resolver.ts`.
 *
 * Same invariants as admin pins: every referenced connection MUST be
 * shared into this space (`integration_connection_shares`, validated in the space-defaults
 * service — an admin can't coerce a member's personal connection), and `connection_ids`
 * carries no FK, as `integration_pins.connection_ids` does not: Postgres has no
 * FK on array elements, so deleting a named connection is refused by the
 * service (`assertConnectionsUnpinned`) and the resolver fails loudly on an id
 * that no longer resolves. An end user's cascade delete removes none of them:
 * an end user's connection is never shared (`assertConnectionShareable`).
 */

import {
  pgTable,
  text,
  uuid,
  boolean,
  timestamp,
  index,
  uniqueIndex,
  check,
  foreignKey,
  primaryKey,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { organizations } from "./organizations.ts";
import { spaces } from "./spaces.ts";
import { packages } from "./packages.ts";

/** A default's set and strength, at either level. */
function defaultSetColumns() {
  return {
    /** The set every agent binds by default. Each id names a member's shared connection. */
    connectionIds: uuid("connection_ids").array().notNull(),
    /** true = force (locks members); false = soft default (members can deviate). */
    enforce: boolean("enforce").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  };
}

/** The check on {@link defaultSetColumns}, named after `tableName`. */
function defaultSetCheck(tableName: string) {
  // 20 = `MAX_CONNECTIONS_PER_INTEGRATION`, spelled out: the schema must not
  // pull `@appstrate/core/integration`'s AFPS graph into drizzle-kit.
  return check(
    `${tableName}_connection_ids_cardinality`,
    sql`cardinality(connection_ids) BETWEEN 1 AND 20`,
  );
}

export const spaceIntegrationDefaults = pgTable(
  "space_integration_defaults",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    spaceId: text("space_id")
      .notNull()
      .references(() => spaces.id, { onDelete: "cascade" }),
    /** Integration package this default governs. */
    integrationId: text("integration_package_id").notNull(),
    ...defaultSetColumns(),
  },
  (table) => [
    // Named: the derived `…_integration_package_id_packages_id_fk` passes 63 bytes.
    foreignKey({
      name: "space_integration_defaults_integration_package_id_fk",
      columns: [table.integrationId],
      foreignColumns: [packages.id],
    }).onDelete("cascade"),
    // One default per (space, integration).
    uniqueIndex("idx_space_integration_defaults_unique").on(table.spaceId, table.integrationId),
    // Reverse lookup (`connection_ids @> …`) for the unshare guard.
    index("idx_space_integration_defaults_connection_ids").using("gin", table.connectionIds),
    defaultSetCheck("space_integration_defaults"),
  ],
);

/**
 * The organization's default per integration, inherited by every TEAM space holding no default of
 * its own for it; a personal space never inherits it. One rule decides the default in force:
 * `apps/api/src/services/defaults-in-force.ts`. Targets are connections of the organization
 * shared with every team space (`all_team_spaces`).
 */
export const orgIntegrationDefaults = pgTable(
  "org_integration_defaults",
  {
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    integrationId: text("integration_package_id")
      .notNull()
      .references(() => packages.id, { onDelete: "cascade" }),
    ...defaultSetColumns(),
  },
  (table) => [
    primaryKey({
      name: "org_integration_defaults_pk",
      columns: [table.orgId, table.integrationId],
    }),
    index("idx_org_integration_defaults_integration_id").on(table.integrationId),
    index("idx_org_integration_defaults_connection_ids").using("gin", table.connectionIds),
    defaultSetCheck("org_integration_defaults"),
  ],
);
