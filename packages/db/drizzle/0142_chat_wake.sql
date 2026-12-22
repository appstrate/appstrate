-- A conversation told by a turn when a run it launched ends (#2742): `runs.chat_end_owed` marks the
-- ends it is still owed, and the index serves their sweep. The woken turn runs with
-- `chat_sessions.turn_choices`, the choices of the conversation's last send.
--
-- LOCK AND COST. One transaction, with every migration pending beside it: ACCESS EXCLUSIVE on
-- `runs` and `chat_sessions` until commit. Both columns are catalog-only (a constant default); the
-- index build scans `runs`.
ALTER TABLE "runs" ADD COLUMN "chat_end_owed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "chat_sessions" ADD COLUMN "turn_choices" jsonb;--> statement-breakpoint
CREATE INDEX "idx_runs_chat_end_owed" ON "runs" USING btree ("completed_at") WHERE "runs"."chat_end_owed";
