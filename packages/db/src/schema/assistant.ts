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
import { user } from "./auth.ts";
import { chatSessions } from "./chat.ts";
import { organizations } from "./organizations.ts";
import { runs } from "./runs.ts";

/**
 * A change of its own settings a person's assistant proposed in a conversation, which only that
 * person applies. Written and read by `apps/api/src/services/assistant/proposals.ts`, which holds
 * the shape of the three documents.
 */
export const assistantProposals = pgTable(
  "assistant_proposals",
  {
    id: text("id").primaryKey(), // prp_ prefix
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /** The assistant it changes. No FK: the card outlives it, and is then out of date. */
    packageId: text("package_id").notNull(),
    chatSessionId: text("chat_session_id").notNull(),
    /** The message that proposed it. */
    runId: text("run_id").notNull(),
    changes: jsonb("changes").notNull(),
    /** The version of each thing `changes` touches, as it was read when proposed. */
    bases: jsonb("bases").notNull(),
    reason: text("reason"),
    status: text("status", { enum: ["open", "applied", "refused", "out_of_date"] })
      .notNull()
      .default("open"),
    /** What the answer did, given again to a second one. */
    outcome: jsonb("outcome"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
  },
  (table) => [
    // A conversation's proposals, and its cascade; then the cascades of the message, the organization
    // and the person.
    index("idx_assistant_proposals_chat_session").on(table.chatSessionId, table.createdAt),
    index("idx_assistant_proposals_run").on(table.runId),
    index("idx_assistant_proposals_org").on(table.orgId),
    index("idx_assistant_proposals_user").on(table.userId),
    foreignKey({
      name: "assistant_proposals_chat_session_org_fk",
      columns: [table.chatSessionId, table.orgId],
      foreignColumns: [chatSessions.id, chatSessions.orgId],
    }).onDelete("cascade"),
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
