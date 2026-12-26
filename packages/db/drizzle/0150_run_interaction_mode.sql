-- The agent's Conversation mark at launch (no CHECK, which would scan `runs`), and the index of a
-- conversation's runs, newest first.
--
-- SHAPE ONLY (`docs/NO_TRANSITIONAL_CODE.md` §2). A run created before this migration keeps NULL,
-- which means "not recorded".
--
-- LOCK AND COST. One transaction, with every migration pending beside it: ACCESS EXCLUSIVE on
-- `runs` until commit, so its reads and writes wait. The column is catalog-only; the index build
-- scans `runs` once and holds only the runs that continue another.
ALTER TABLE "runs" ADD COLUMN "interaction_mode" text;--> statement-breakpoint
CREATE INDEX "idx_runs_conversation_started" ON "runs" USING btree ("conversation_id","started_at") WHERE "runs"."conversation_id" IS NOT NULL;
