-- 0156 — what is said to an agent has its own place on a run, beside its parameters: `runs.message`,
-- with the files that came with it, `runs.message_authored`, whether the person the run acts for wrote
-- it from the dashboard, and `runs.reported_history`, the earlier exchange an application reports. A
-- schedule keeps the message each of its runs is given (`package_schedules.message`). A message of the
-- assistant's chat is its transcript entry: the first CHECK keeps a copy off its run.
-- Every existing row keeps NULL, which is what a run and a schedule without a message store.
-- Four columns with no rewrite, then one scan of `runs` for both CHECKs.
-- ACCESS EXCLUSIVE on `runs` and `package_schedules` until commit.
ALTER TABLE "runs" ADD COLUMN "message" jsonb;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "message_authored" boolean;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "reported_history" jsonb;--> statement-breakpoint
ALTER TABLE "package_schedules" ADD COLUMN "message" jsonb;--> statement-breakpoint
ALTER TABLE "runs"
	ADD CONSTRAINT "runs_chat_message_not_copied" CHECK (message_session_id IS NULL OR (message IS NULL AND reported_history IS NULL)),
	ADD CONSTRAINT "runs_message_authored_iff_message" CHECK ((message IS NULL) = (message_authored IS NULL));
