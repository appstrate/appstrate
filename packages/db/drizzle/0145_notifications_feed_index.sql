-- The notifications history: one recipient's rows across the spaces of an organization, read or not,
-- newest first. `idx_notifications_feed` serves its pages, and the two deletes by recipient (a member
-- removed, an end-user deleted) that `idx_notifications_recipient` was for.
--
-- LOCK AND COST. ACCESS EXCLUSIVE on `notifications` until the transaction of the pending migrations
-- commits: its reads and writes wait. The index build scans and sorts the table once.
--
-- ROLLBACK: a previous build runs on this index unchanged.
DROP INDEX "idx_notifications_recipient";--> statement-breakpoint
CREATE INDEX "idx_notifications_feed" ON "notifications" USING btree ("org_id","recipient_type","recipient_id","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);
