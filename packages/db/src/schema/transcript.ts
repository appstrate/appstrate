// SPDX-License-Identifier: Apache-2.0

import { sql } from "drizzle-orm";
import {
  pgTable,
  text,
  timestamp,
  json,
  uuid,
  index,
  bigserial,
  check,
  foreignKey,
} from "drizzle-orm/pg-core";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";
import { organizations } from "./organizations.ts";
import { runs } from "./runs.ts";
import { chatSessions } from "./chat.ts";

/**
 * One transcript for runs and chat conversations (#2715): one row per entry, appended. A run's
 * entries name it, a conversation's name it, and those of a chat message (a run of a conversation)
 * name both, so the same rows are read as either. `id` is the entry's position — it orders, pages
 * and resumes a stream; `created_at` is for display only.
 */
export const transcriptEntries = pgTable(
  "transcript_entries",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    runId: text("run_id"),
    chatSessionId: text("chat_session_id"),
    /**
     * The turn the entry belongs to: the run id for a run's entries; in a conversation alone,
     * `trn_<32 hex>` for a chat turn (one migrated from `chat_messages` by script 0074 hashes it
     * from the conversation and message ids) and `run_notice_<run id>` for a run's notice.
     */
    turnId: text("turn_id").notNull(),
    kind: text("kind").notNull().$type<TranscriptEntryBody["kind"]>(),
    /**
     * `json`, not `jsonb`, which reorders an object's keys: a tool call's arguments go back to the
     * model in the order it wrote them, the only one its provider may hold in its prompt cache.
     */
    entry: json("entry").$type<TranscriptEntryBody>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("idx_transcript_entries_run")
      .on(table.runId, table.id)
      .where(sql`${table.runId} IS NOT NULL`),
    index("idx_transcript_entries_chat_session")
      .on(table.chatSessionId, table.id)
      .where(sql`${table.chatSessionId} IS NOT NULL`),
    // The last `output` step of a run.
    index("idx_transcript_entries_run_output")
      .on(table.runId, table.id)
      .where(
        sql`${table.runId} IS NOT NULL AND ${table.kind} = 'step' AND (${table.entry} ->> 'type') = 'output'`,
      ),
    // Scanned by the organization FK's cascade.
    index("idx_transcript_entries_org_id").on(table.orgId),
    foreignKey({
      name: "transcript_entries_run_id_org_id_fk",
      columns: [table.runId, table.orgId],
      foreignColumns: [runs.id, runs.orgId],
    }).onDelete("cascade"),
    foreignKey({
      name: "transcript_entries_chat_session_id_org_id_fk",
      columns: [table.chatSessionId, table.orgId],
      foreignColumns: [chatSessions.id, chatSessions.orgId],
    }).onDelete("cascade"),
    check("transcript_entries_owned", sql`run_id IS NOT NULL OR chat_session_id IS NOT NULL`),
    check("transcript_entries_kind_valid", sql`kind IN ('message', 'step')`),
    // `kind` is the indexable copy of the entry's own discriminator; an entry without one fails.
    check(
      "transcript_entries_kind_matches_entry",
      sql`kind IS NOT DISTINCT FROM (entry ->> 'kind')`,
    ),
  ],
);
