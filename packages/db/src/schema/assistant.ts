// SPDX-License-Identifier: Apache-2.0

import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import { organizations } from "./organizations.ts";
import { runs } from "./runs.ts";

/**
 * A change of its own settings a person's assistant proposed in a conversation, which only that
 * person applies. Written and read by `apps/api/src/services/assistant/proposals.ts`, which holds
 * the shape of `changes`.
 */
export const assistantProposals = pgTable(
  "assistant_proposals",
  {
    id: text("id").primaryKey(), // prp_ prefix
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** The message that proposed it, which says whose it is, in which conversation, of which assistant. */
    runId: text("run_id").notNull(),
    changes: jsonb("changes").notNull(),
    reason: text("reason").notNull(),
    status: text("status", { enum: ["open", "applied", "refused", "out_of_date"] })
      .notNull()
      .default("open"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
  },
  (table) => [
    index("idx_assistant_proposals_run").on(table.runId),
    index("idx_assistant_proposals_org").on(table.orgId),
    foreignKey({
      name: "assistant_proposals_run_org_fk",
      columns: [table.runId, table.orgId],
      foreignColumns: [runs.id, runs.orgId],
    }).onDelete("cascade"),
    check(
      "assistant_proposals_status_valid",
      sql`status IN ('open', 'applied', 'refused', 'out_of_date')`,
    ),
    check(
      "assistant_proposals_decided_iff_answered",
      sql`(status = 'open') = (decided_at IS NULL)`,
    ),
  ],
);
