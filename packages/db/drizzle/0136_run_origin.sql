-- What launched a run through the platform (#2715): a chat conversation's tool call, or a run's
-- call to the Appstrate MCP server. `chat_session_id` held the conversation half under another
-- name and is renamed, with its foreign key and index, to `origin_chat_session_id`;
-- `origin_run_id` (FK to `runs`, SET NULL) and `origin_tool_call_id` are new. At most one origin.
-- The tool call id is written only beside an origin but outlives it: a CHECK pairing them would
-- refuse the FKs' own SET NULL. No backfill: NULL is "not recorded".
--
-- LOCK AND COST. One transaction. The renames and `ADD COLUMN` without a default are
-- catalog-only; the foreign key and the CHECK scan `runs` once each, and the index is built
-- over the rows with an origin run (none yet): ACCESS EXCLUSIVE on `runs` until commit.
ALTER TABLE "runs" RENAME COLUMN "chat_session_id" TO "origin_chat_session_id";--> statement-breakpoint
ALTER TABLE "runs" RENAME CONSTRAINT "runs_chat_session_id_org_id_fk" TO "runs_origin_chat_session_id_org_id_fk";--> statement-breakpoint
ALTER INDEX "idx_runs_chat_session_started" RENAME TO "idx_runs_origin_chat_session_started";--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "origin_run_id" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "origin_tool_call_id" text;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_origin_run_id_runs_id_fk" FOREIGN KEY ("origin_run_id") REFERENCES "public"."runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_runs_origin_run_started" ON "runs" USING btree ("origin_run_id","started_at") WHERE "runs"."origin_run_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_at_most_one_origin" CHECK (origin_run_id IS NULL OR origin_chat_session_id IS NULL);
