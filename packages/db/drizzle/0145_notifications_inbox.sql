-- The notifications history: one recipient's rows across the spaces of an organization, read or not,
-- newest first. `idx_notifications_feed` serves its pages, and the two deletes by recipient (a member
-- removed, an end-user deleted) that `idx_notifications_recipient` was for.
--
-- `uq_notifications_run_failed_unread` holds the failures of one agent to one unread notice that
-- counts them. It covers only the rows that carry a count, so it builds whatever unread failures the
-- table holds: no row written before this release has one.
--
-- `uq_notifications_tools_review_unread` takes `org_id`: a system integration is reviewed in each
-- organization, and someone who decides in two is asked by both. A wider key only admits more rows,
-- so it builds on whatever the narrower one held.
--
-- LOCK AND COST. ACCESS EXCLUSIVE on `notifications` until the transaction of the pending migrations
-- commits: its reads and writes wait. Each index build scans the table once; the first also sorts it.
--
-- ROLLBACK: a previous build runs on these indexes unchanged; its inserts name no conflict target.
DROP INDEX "idx_notifications_recipient";--> statement-breakpoint
DROP INDEX "uq_notifications_tools_review_unread";--> statement-breakpoint
CREATE INDEX "idx_notifications_feed" ON "notifications" USING btree ("org_id","recipient_type","recipient_id","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);--> statement-breakpoint
CREATE UNIQUE INDEX "uq_notifications_run_failed_unread" ON "notifications" USING btree ("recipient_type","recipient_id","space_id",("payload"->>'packageId')) WHERE "notifications"."type" = 'run_failed' AND "notifications"."read_at" IS NULL AND "notifications"."payload"->>'failures' IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_notifications_tools_review_unread" ON "notifications" USING btree ("org_id","recipient_type","recipient_id",("payload"->>'packageId')) WHERE "notifications"."type" = 'integration_tools_review' AND "notifications"."read_at" IS NULL;
