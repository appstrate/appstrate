-- One transcript for runs and chat conversations (#2715): one row per entry, appended, owned by
-- exactly one run or one chat conversation, each through a tenant-bound composite FK that
-- cascades. `id` is the entry's position (ordering, paging, stream resume); `created_at` is for
-- display only. `run_logs` and `chat_messages` are retired by later changes. No backfill.
--
-- LOCK AND COST. One transaction. A new, empty table: its foreign keys are validated against no
-- rows, and the indexes are built over none. Adding the FKs takes SHARE ROW EXCLUSIVE on
-- `organizations`, `runs` and `chat_sessions` until commit, without scanning them.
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
	CONSTRAINT "transcript_entries_kind_valid" CHECK (kind IN ('message', 'step'))
);
--> statement-breakpoint
ALTER TABLE "transcript_entries" ADD CONSTRAINT "transcript_entries_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transcript_entries" ADD CONSTRAINT "transcript_entries_run_id_org_id_fk" FOREIGN KEY ("run_id","org_id") REFERENCES "public"."runs"("id","org_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transcript_entries" ADD CONSTRAINT "transcript_entries_chat_session_id_org_id_fk" FOREIGN KEY ("chat_session_id","org_id") REFERENCES "public"."chat_sessions"("id","org_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_transcript_entries_run" ON "transcript_entries" USING btree ("run_id","id") WHERE "transcript_entries"."run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_transcript_entries_chat_session" ON "transcript_entries" USING btree ("chat_session_id","id") WHERE "transcript_entries"."chat_session_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_transcript_entries_run_output" ON "transcript_entries" USING btree ("run_id","id") WHERE "transcript_entries"."run_id" IS NOT NULL AND "transcript_entries"."kind" = 'step' AND ("transcript_entries"."entry" ->> 'type') = 'output';--> statement-breakpoint
CREATE INDEX "idx_transcript_entries_org_id" ON "transcript_entries" USING btree ("org_id");--> statement-breakpoint
-- The run log rows no longer stream: the transcript does (transcript_entry_insert, installed at boot).
DROP TRIGGER IF EXISTS "run_logs_notify_trigger" ON "run_logs";--> statement-breakpoint
DROP FUNCTION IF EXISTS notify_run_log_insert();
