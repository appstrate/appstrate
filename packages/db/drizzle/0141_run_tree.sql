-- Run trees (#2742): a run launched by the platform's native `start_run` tool records the root of
-- its tree. Its parent is `origin_run_id`; the root's living descendants are counted for the cap.
--
-- LOCK AND COST. One transaction, with every migration pending beside it: ACCESS EXCLUSIVE on
-- `runs` until commit, so its reads and writes wait. The column is catalog-only; the foreign key
-- and the index build each scan `runs`.
ALTER TABLE "runs" ADD COLUMN "root_run_id" text;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_root_run_id_org_id_fk" FOREIGN KEY ("root_run_id","org_id") REFERENCES "public"."runs"("id","org_id") ON DELETE SET NULL ("root_run_id") ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_runs_root_run_status" ON "runs" USING btree ("root_run_id","status") WHERE "runs"."root_run_id" IS NOT NULL;
