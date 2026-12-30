-- 0155 — `runs.conversation_id` becomes `runs.exchange_id`, the name `chat_sessions.exchange_id` gives the
-- same thing: the id of the run that opened the exchange. Its index is renamed with it. Metadata only:
-- no row rewritten, no scan. ACCESS EXCLUSIVE on `runs` until commit.
-- A rename leaves the text of a function as it was: where a build that read the old column has booted,
-- `notify_run_change` would fail every write its triggers fire on. It goes with them, and the boot
-- installs all three before it serves (`createNotifyTriggers`).
DROP FUNCTION IF EXISTS notify_run_change() CASCADE;--> statement-breakpoint
ALTER TABLE "runs" RENAME COLUMN "conversation_id" TO "exchange_id";--> statement-breakpoint
ALTER INDEX "idx_runs_conversation_started" RENAME TO "idx_runs_exchange_started";
