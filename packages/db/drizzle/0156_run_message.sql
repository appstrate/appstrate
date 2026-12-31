-- 0156 — what is said to an agent has its own place on a run, beside its parameters: `runs.message`,
-- with the files that came with it, `runs.message_authored`, whether the person the run acts for wrote
-- it from the dashboard, and `runs.reported_history`, the earlier exchange an application reports.
-- So do the files an inline run is given for context, `runs.context_files`.
-- `runs.message_field`, which named a parameter as holding it, goes. A schedule keeps the message each
-- of its runs is given (`package_schedules.message`). A message of the assistant's chat is its
-- transcript entry: the first CHECK keeps a copy off its run.
-- Every existing row keeps NULL, which is what a run and a schedule without a message store.
-- LOCK AND COST. One ACCESS EXCLUSIVE on `runs`, one on `package_schedules`, until commit, for changes
-- of the catalog alone: PostgreSQL rewrites and scans no row to drop a column, to add one without a
-- default, nor to add a CHECK `NOT VALID` (9.2 and later). Both CHECKs hold every write from here on,
-- and pass the rows there are, whose columns are new. The migration of a later release validates them:
-- in this one the scan would run under this lock, since one transaction applies every pending file.
ALTER TABLE "runs"
	DROP COLUMN "message_field",
	ADD COLUMN "message" jsonb,
	ADD COLUMN "message_authored" boolean,
	ADD COLUMN "reported_history" jsonb,
	ADD COLUMN "context_files" jsonb,
	ADD CONSTRAINT "runs_chat_message_not_copied" CHECK (message_session_id IS NULL OR (message IS NULL AND reported_history IS NULL AND context_files IS NULL)) NOT VALID,
	ADD CONSTRAINT "runs_message_authored_iff_message" CHECK ((message IS NULL) = (message_authored IS NULL)) NOT VALID;--> statement-breakpoint
ALTER TABLE "package_schedules" ADD COLUMN "message" jsonb;
