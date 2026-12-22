-- Run trees and woken conversations (#2742).
--
-- `runs.root_run_id`: the root of the tree a run launched by the platform's `start_run` tool
-- belongs to. Its parent is `origin_run_id`; the root's living descendants are counted for the cap.
-- `runs.chat_end_owed`: the conversation that launched the run is still to be told its end; the
-- index serves their sweep. The turn that tells it runs with `chat_sessions.turn_choices`, the
-- choices of the conversation's last send.
--
-- LOCK AND COST. One transaction, with every migration pending beside it: ACCESS EXCLUSIVE on
-- `runs` and `chat_sessions` until commit, so their reads and writes wait. The columns are
-- catalog-only; the foreign key and the two index builds each scan `runs`.
ALTER TABLE "runs" ADD COLUMN "chat_end_owed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "root_run_id" text;--> statement-breakpoint
ALTER TABLE "chat_sessions" ADD COLUMN "turn_choices" jsonb;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_root_run_id_org_id_fk" FOREIGN KEY ("root_run_id","org_id") REFERENCES "public"."runs"("id","org_id") ON DELETE SET NULL ("root_run_id") ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_runs_chat_end_owed" ON "runs" USING btree ("completed_at") WHERE "runs"."chat_end_owed" AND "runs"."origin_chat_session_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_runs_root_run_status" ON "runs" USING btree ("root_run_id","status") WHERE "runs"."root_run_id" IS NOT NULL;
