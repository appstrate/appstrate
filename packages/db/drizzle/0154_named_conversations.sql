-- 0154 — a conversation can be the name of an exchange of an agent's runs: `chat_sessions.exchange_id`,
-- the run that opened the exchange, one conversation at most for each; `unlisted`, taken off the chat
-- list by its person. A conversation with the assistant has neither, which every existing row is. The
-- CHECK keeps a named one empty of what the assistant's alone holds.
-- `runs.authored_fields`: the input fields that the person's own dashboard request carried, which they
-- read back whatever their role. NULL (not recorded) on every existing run.
-- Three columns with no rewrite, then one scan of `chat_sessions` for the index and one for the CHECK.
-- ACCESS EXCLUSIVE on `runs` and `chat_sessions` until commit.
ALTER TABLE "runs" ADD COLUMN "authored_fields" text[];--> statement-breakpoint
ALTER TABLE "chat_sessions" ADD COLUMN "exchange_id" text;--> statement-breakpoint
ALTER TABLE "chat_sessions" ADD COLUMN "unlisted" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_chat_sessions_exchange" ON "chat_sessions" USING btree ("exchange_id") WHERE "chat_sessions"."exchange_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "chat_sessions" ADD CONSTRAINT "chat_sessions_named_holds_nothing" CHECK ((exchange_id IS NULL AND NOT unlisted) OR (
        exchange_id IS NOT NULL AND space_id IS NOT NULL AND NOT restricted
        AND head_run_id IS NULL AND model_id IS NULL AND generation IS NULL
        AND last_answer_entry_id IS NULL AND last_read_entry_id IS NULL
        AND skill_discovery AND pinned_skills = '{}'::text[]
        AND active_stream_id IS NULL AND skill_status = '{}'::jsonb AND turn_choices IS NULL
      ));
