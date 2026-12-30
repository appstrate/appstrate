-- 0154 — a conversation can be held with an agent: its messages are runs of the exchange
-- `chat_sessions.exchange_id` names (the run that opened it), and `head_run_id` is the last of them. A
-- conversation with the assistant has no exchange, which every existing row is. The CHECK gives an
-- agent conversation a space and a last message, and keeps it empty of what the assistant's alone
-- holds. The index serves the read of a run, which names the conversation it is a message of.
-- `runs.authored_fields`: the input fields that the person's own dashboard request carried, which they
-- read back whatever their role. NULL (not recorded) on every existing run.
-- Two columns with no rewrite, then one scan of `chat_sessions` for the index and one for the CHECK.
-- ACCESS EXCLUSIVE on `runs` and `chat_sessions` until commit.
ALTER TABLE "runs" ADD COLUMN "authored_fields" text[];--> statement-breakpoint
ALTER TABLE "chat_sessions" ADD COLUMN "exchange_id" text;--> statement-breakpoint
CREATE INDEX "idx_chat_sessions_exchange" ON "chat_sessions" USING btree ("exchange_id") WHERE "chat_sessions"."exchange_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "chat_sessions" ADD CONSTRAINT "chat_sessions_agent_holds_nothing" CHECK (exchange_id IS NULL OR (
        space_id IS NOT NULL AND head_run_id IS NOT NULL AND NOT restricted
        AND model_id IS NULL AND generation IS NULL
        AND last_answer_entry_id IS NULL AND last_read_entry_id IS NULL
        AND skill_discovery AND pinned_skills = '{}'::text[]
      ));
