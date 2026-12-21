-- A turn woken by an ended run (#2742) runs with the choices of the conversation's last send. The
-- index serves the sweep of the recent ends no conversation was told.
ALTER TABLE "chat_sessions" ADD COLUMN "turn_choices" jsonb;--> statement-breakpoint
CREATE INDEX "idx_runs_origin_chat_completed" ON "runs" USING btree ("completed_at") WHERE "runs"."origin_chat_session_id" IS NOT NULL;
