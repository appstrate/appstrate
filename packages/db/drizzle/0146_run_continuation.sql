-- A run continues a finished run of the same agent.
--
-- `runs.previous_run_id`: the run it continues; its index serves "the runs that continue this one"
-- and the foreign key's SET NULL. `runs.conversation_id`: the run that opened the conversation, with
-- no foreign key, as it outlives that run.
--
-- SHAPE ONLY (`docs/NO_TRANSITIONAL_CODE.md` §2). A run created before this migration keeps both
-- NULL, which is what a first turn stores.
--
-- LOCK AND COST. One transaction, with every migration pending beside it: ACCESS EXCLUSIVE on
-- `runs` until commit, so its reads and writes wait. The columns are catalog-only; the foreign key
-- and the index build each scan `runs` and find nothing to check or to index.
ALTER TABLE "runs" ADD COLUMN "previous_run_id" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "conversation_id" text;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_previous_run_id_org_id_fk" FOREIGN KEY ("previous_run_id","org_id") REFERENCES "public"."runs"("id","org_id") ON DELETE SET NULL ("previous_run_id") ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_runs_previous_run_started" ON "runs" USING btree ("previous_run_id","started_at") WHERE "runs"."previous_run_id" IS NOT NULL;
