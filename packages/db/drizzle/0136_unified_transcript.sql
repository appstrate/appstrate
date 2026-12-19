-- One transcript for runs and chat conversations, and what launched a run (#2715). No backfill:
-- NULL is "not recorded".
--
-- 1. `runs`: what launched a run through the platform, a chat conversation's tool call or a run's
--    call to the Appstrate MCP server. `chat_session_id` held the conversation half under another
--    name and is renamed, with its foreign key and index, to `origin_chat_session_id`;
--    `origin_run_id` (tenant-bound composite FK to `runs`, `SET NULL (origin_run_id)`) and
--    `origin_tool_call_id` are new. At most one origin. The tool call id is written only beside
--    an origin but outlives it: a CHECK pairing them would refuse the FKs' own SET NULL.
-- 2. `transcript_entries`: one row per entry, appended, owned by exactly one run or one chat
--    conversation, each through a tenant-bound composite FK that cascades. `id` is the entry's
--    position (ordering, paging, stream resume); `created_at` is for display only. The run log
--    rows no longer stream: the transcript does (`transcript_entry_insert`, installed at boot).
-- 3. `chat_sessions`: the read-state watermarks point into the transcript (`transcript_entries.id`
--    positions, no longer `chat_messages.seq`). Renamed in place: the values carried over are
--    still `chat_messages.seq` pointers until data script `0074` rewrites them with the
--    conversations' entries (boot guard).
--
-- LOCK AND COST. One transaction. The renames and `ADD COLUMN` without a default are
-- catalog-only; the `runs` foreign key and CHECK scan `runs` once each, and its index is built
-- over the rows with an origin run (none yet): ACCESS EXCLUSIVE on `runs` and `chat_sessions`
-- until commit. `transcript_entries` is new and empty: its foreign keys are validated against no
-- rows (SHARE ROW EXCLUSIVE on `organizations`, `runs` and `chat_sessions`).
ALTER TABLE "runs" RENAME COLUMN "chat_session_id" TO "origin_chat_session_id";--> statement-breakpoint
ALTER TABLE "runs" RENAME CONSTRAINT "runs_chat_session_id_org_id_fk" TO "runs_origin_chat_session_id_org_id_fk";--> statement-breakpoint
ALTER INDEX "idx_runs_chat_session_started" RENAME TO "idx_runs_origin_chat_session_started";--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "origin_run_id" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "origin_tool_call_id" text;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_origin_run_id_org_id_fk" FOREIGN KEY ("origin_run_id","org_id") REFERENCES "public"."runs"("id","org_id") ON DELETE SET NULL ("origin_run_id") ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_runs_origin_run_started" ON "runs" USING btree ("origin_run_id","started_at") WHERE "runs"."origin_run_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_at_most_one_origin" CHECK (origin_run_id IS NULL OR origin_chat_session_id IS NULL);--> statement-breakpoint
CREATE TABLE "transcript_entries" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"run_id" text,
	"chat_session_id" text,
	"turn_id" text NOT NULL,
	"kind" text NOT NULL,
	"entry" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "transcript_entries_one_owner" CHECK ((run_id IS NULL) <> (chat_session_id IS NULL)),
	CONSTRAINT "transcript_entries_kind_valid" CHECK (kind IN ('message', 'step')),
	CONSTRAINT "transcript_entries_kind_matches_entry" CHECK (kind IS NOT DISTINCT FROM (entry ->> 'kind'))
);
--> statement-breakpoint
ALTER TABLE "transcript_entries" ADD CONSTRAINT "transcript_entries_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transcript_entries" ADD CONSTRAINT "transcript_entries_run_id_org_id_fk" FOREIGN KEY ("run_id","org_id") REFERENCES "public"."runs"("id","org_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transcript_entries" ADD CONSTRAINT "transcript_entries_chat_session_id_org_id_fk" FOREIGN KEY ("chat_session_id","org_id") REFERENCES "public"."chat_sessions"("id","org_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_transcript_entries_run" ON "transcript_entries" USING btree ("run_id","id") WHERE "transcript_entries"."run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_transcript_entries_chat_session" ON "transcript_entries" USING btree ("chat_session_id","id") WHERE "transcript_entries"."chat_session_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_transcript_entries_run_output" ON "transcript_entries" USING btree ("run_id","id") WHERE "transcript_entries"."run_id" IS NOT NULL AND "transcript_entries"."kind" = 'step' AND ("transcript_entries"."entry" ->> 'type') = 'output';--> statement-breakpoint
CREATE INDEX "idx_transcript_entries_org_id" ON "transcript_entries" USING btree ("org_id");--> statement-breakpoint
DROP TRIGGER IF EXISTS "run_logs_notify_trigger" ON "run_logs";--> statement-breakpoint
DROP FUNCTION IF EXISTS notify_run_log_insert();--> statement-breakpoint
ALTER TABLE "chat_sessions" RENAME COLUMN "last_assistant_seq" TO "last_answer_entry_id";--> statement-breakpoint
ALTER TABLE "chat_sessions" RENAME COLUMN "last_read_seq" TO "last_read_entry_id";
