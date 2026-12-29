// SPDX-License-Identifier: Apache-2.0

import { sql } from "drizzle-orm";
import {
  pgTable,
  text,
  timestamp,
  jsonb,
  uuid,
  index,
  bigserial,
  bigint,
  unique,
  uniqueIndex,
  primaryKey,
  foreignKey,
  boolean,
  check,
  type PgTableExtraConfigValue,
} from "drizzle-orm/pg-core";
import type { ModelGenerationSettings } from "@appstrate/core/model-generation";
import { organizations } from "./organizations.ts";
import { spaces } from "./spaces.ts";
import { user } from "./auth.ts";
import { runs } from "./runs.ts";

// Chat tables — owned by the core schema (modules own no tables), consumed by
// the `@appstrate/module-chat` workspace module. Created by the system
// migration pipeline at boot; they exist regardless of whether the chat
// module is loaded in `MODULES`. Behavior (routes, RBAC, UI) lives in
// `packages/module-chat`.

/**
 * The conversations of a person, of two kinds told apart by `exchange_id`: those held with their
 * assistant (NULL), and the named ones, each the name of an exchange of an agent's runs they replied
 * to. What the first kind alone holds stays at its default on the second
 * (`chat_sessions_named_holds_nothing`), and its readers and writers leave the second out
 * (`withAssistant`, `conversation-spaces.ts`).
 */
export const chatSessions = pgTable(
  "chat_sessions",
  {
    id: text("id").primaryKey(), // chs_ prefix
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    // onDelete cascade + files cascade with the session: no path deletes
    // `user` rows today, but any FUTURE user-deletion feature MUST route through
    // a service that first enumerates this user's session files into the
    // storage-deletion outbox (`storage_deletion_jobs`) — same contract as
    // space / end-user deletion (see spaces.ts / end-users.ts).
    // A raw `DELETE FROM "user"` would cascade the files with no outbox
    // job and orphan their S3 objects forever.
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /**
     * The conversation's ORIGIN space: the space selected when it was created, NULL when it
     * was created from the overview. It is not an owner: lists, filters and opening do not
     * depend on it. It gives the default space of a request naming none, and the space a
     * limited conversation is confined to. Deleting the space detaches the
     * conversation (NULL, and `restricted` false: `deleteSpace` writes both in its transaction).
     * A named conversation's is that of its runs, and it is deleted with it.
     */
    spaceId: text("space_id"),
    /**
     * The exchange it names: the id of the run that opened it (`runs.conversation_id`). No FK: the
     * exchange outlives that run.
     */
    exchangeId: text("exchange_id"),
    /** A named conversation its person took off the chat list; their next reply puts it back. */
    unlisted: boolean("unlisted").notNull().default(false),
    /** Confined to its origin space (its turns' allowlist is that space alone); needs an origin space. */
    restricted: boolean("restricted").notNull().default(false),
    title: text("title"),
    /** The last message of the current path, which the next one continues; NULL before the first. */
    headRunId: text("head_run_id"),
    // The model chosen for this conversation and its settings; NULL: the assistant's, else the
    // organization's default.
    modelId: text("model_id"),
    generation: jsonb("generation").$type<ModelGenerationSettings>(),
    // `active_stream_id`, `skill_status` and `turn_choices` are dropped by the release that follows
    // the one whose conversations are runs: only that release's predecessor writes them.
    activeStreamId: text("active_stream_id"),
    // Read-state watermarks as POSITIONS of the conversation's transcript
    // (`transcript_entries.id`), the read-marker model of Slack/Discord/Matrix:
    // ordering comes from insertion, never from a clock. `lastAnswerEntryId`
    // advances when an answer is stored (a turn's end, a run notice);
    // `lastReadEntryId` advances monotonically (GREATEST) when the owner marks
    // the session read — or sends a message, since sending implies having seen
    // the thread. A session is unread when lastAnswerEntryId > lastReadEntryId;
    // the comparison lives server-side in the DTO so only a boolean crosses the wire.
    lastAnswerEntryId: bigint("last_answer_entry_id", { mode: "number" }),
    lastReadEntryId: bigint("last_read_entry_id", { mode: "number" }),
    // `false`: the turn holds no `skills:*`; the pinned skills are still injected.
    skillDiscovery: boolean("skill_discovery").notNull().default(true),
    // No FK: re-resolved every turn, a missing package becomes a notice.
    pinnedSkills: text("pinned_skills")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    // What the last turn that claimed the conversation did with each pin it evaluated. A pin
    // without an entry has not been evaluated yet; a key no longer pinned is ignored.
    skillStatus: jsonb("skill_status")
      .$type<Partial<Record<string, ChatSkillStatusEntry>>>()
      .notNull()
      .default({}),
    // What the last message a person sent chose for its turn.
    turnChoices: jsonb("turn_choices").$type<ChatTurnChoices>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  // Typed: `runs` references this table in turn, which leaves nothing to infer from.
  (table): PgTableExtraConfigValue[] => [
    index("idx_chat_sessions_org_user").on(table.orgId, table.userId),
    index("idx_chat_sessions_space_user").on(table.spaceId, table.userId),
    // Referencing-side index: deleting a run clears it from its conversation.
    index("idx_chat_sessions_head_run")
      .on(table.headRunId)
      .where(sql`${table.headRunId} IS NOT NULL`),
    // One name per exchange, its forks included.
    uniqueIndex("uq_chat_sessions_exchange")
      .on(table.exchangeId)
      .where(sql`${table.exchangeId} IS NOT NULL`),
    check("chat_sessions_restricted_needs_space", sql`restricted = false OR space_id IS NOT NULL`),
    check(
      "chat_sessions_named_holds_nothing",
      sql`(exchange_id IS NULL AND NOT unlisted) OR (
        exchange_id IS NOT NULL AND space_id IS NOT NULL AND NOT restricted
        AND head_run_id IS NULL AND model_id IS NULL AND generation IS NULL
        AND last_answer_entry_id IS NULL AND last_read_entry_id IS NULL
        AND skill_discovery AND pinned_skills = '{}'::text[]
        AND active_stream_id IS NULL AND skill_status = '{}'::jsonb AND turn_choices IS NULL
      )`,
    ),
    // Referenced target of the composite tenant-integrity FK on
    // `llm_usage(chat_session_id, org_id)`: Postgres needs a unique index
    // covering exactly these columns for the FK to attach. Trivially valid —
    // `id` alone is the PK, so `(id, org_id)` can never collide.
    uniqueIndex("uq_chat_sessions_id_org_id").on(table.id, table.orgId),
    // Tenant-integrity FK: the origin space is inseparable from the session's org. A NULL
    // `space_id` passes (MATCH SIMPLE). No delete action: `deleteSpace` detaches the
    // conversations first, lifting their limit (`chat_sessions_restricted_needs_space`) in the
    // same write; an organization delete removes them in the same statement as its spaces.
    foreignKey({
      name: "chat_sessions_space_id_org_id_fk",
      columns: [table.spaceId, table.orgId],
      foreignColumns: [spaces.id, spaces.orgId],
    }),
    // Migration 0151 writes `ON DELETE SET NULL ("head_run_id")`, so `org_id` is not nulled: Drizzle
    // cannot express that column list.
    foreignKey({
      name: "chat_sessions_head_run_id_org_id_fk",
      columns: [table.headRunId, table.orgId],
      foreignColumns: [runs.id, runs.orgId],
    }).onDelete("set null"),
  ],
);

/**
 * The spaces a conversation touched besides its origin space (`chat_sessions.space_id`,
 * which is touched by definition and recorded here never): tool calls naming a `space_id`,
 * `skill://` / `appfile://` reads, attachments. A conversation belongs to the organization
 * and its author; spaces are filters over the touched set. It is opened only while its
 * reader reaches every space of that set with `chat:read`; a deleted space drops out of the
 * record by cascade.
 */
export const chatSessionSpaces = pgTable(
  "chat_session_spaces",
  {
    sessionId: text("session_id").notNull(),
    spaceId: text("space_id").notNull(),
    /** The session's org, and so the space's: both composite FKs below pin it. */
    orgId: uuid("org_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.sessionId, table.spaceId] }),
    // Scanned by the space FK's cascade.
    index("idx_chat_session_spaces_space").on(table.spaceId),
    foreignKey({
      name: "chat_session_spaces_session_org_fk",
      columns: [table.sessionId, table.orgId],
      foreignColumns: [chatSessions.id, chatSessions.orgId],
    }).onDelete("cascade"),
    foreignKey({
      name: "chat_session_spaces_space_org_fk",
      columns: [table.spaceId, table.orgId],
      foreignColumns: [spaces.id, spaces.orgId],
    }).onDelete("cascade"),
  ],
);

/**
 * The conversations' messages as the chat stored them before its transcript
 * (`transcript_entries`, owner `chat_session_id`), kept one release for the
 * conversion script `scripts/migration/0074-unified-transcript.ts`, its one
 * reader; nothing writes it. The following release drops it.
 */
/** An AI SDK `UIMessage` without its `id`, declared structurally (no `ai` dep here). */
export interface ChatMessageContent {
  role: string;
  parts: unknown[];
  metadata?: unknown;
}

export const chatMessages = pgTable(
  "chat_messages",
  {
    seq: bigserial("seq", { mode: "number" }).primaryKey(),
    sessionId: text("session_id")
      .notNull()
      .references(() => chatSessions.id, { onDelete: "cascade" }),
    /** Client-generated message id (the format adapter's identity). */
    messageId: text("message_id").notNull(),
    content: jsonb("content").$type<ChatMessageContent>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("uq_chat_messages_session_message").on(table.sessionId, table.messageId),
    index("idx_chat_messages_session_seq").on(table.sessionId, table.seq),
  ],
);

/** What a turn did with a pinned skill (`runs.message_choices.pins`): `injected`, or why it left it out. */
export const chatSkillStatusValues = [
  "injected",
  "over_budget",
  "unavailable",
  "unreadable",
] as const;
export type ChatSkillStatus = (typeof chatSkillStatusValues)[number];

/** A turn's verdict on one pin; `chars`: its SKILL.md length, when the turn read it. */
export interface ChatSkillStatusEntry {
  status: ChatSkillStatus;
  chars?: number | null;
}

/** The choices a send carries besides its message (`chat_sessions.turn_choices`); absent: the default. Read by script 0078 alone. */
export interface ChatTurnChoices {
  modelId?: string;
  generation?: ModelGenerationSettings;
  inlineRunsUseChatModel?: boolean;
  contextAllSpaces?: boolean;
  /** The interface's language, as a two-letter subtag. */
  locale?: string;
  /** The role preview it was sent under: its raw `X-View-As`, which every turn validates again. */
  viewAs?: string;
}
