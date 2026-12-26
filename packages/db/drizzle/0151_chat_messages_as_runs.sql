-- A chat message is a run of its conversation, answered by its author's assistant.
--
-- `runs.message_session_id`: the conversation the run is a message of. `chat_sessions.head_run_id`: the
-- message the next one continues. `spaces.assistant_package_id`: the agent that answers.
-- `runs.platform_ceiling`: the bounds under which a run holds Appstrate's own tools.
-- A message's transcript entries, `llm_usage` and `connection_calls` rows name the run and the
-- conversation, so `transcript_entries_one_owner` becomes "at least one owner", and
-- `llm_usage_context_single` and `connection_calls_one_context` go. A run launched by a message names
-- both origins and is a root: `runs_at_most_one_origin` becomes that.
--
-- SHAPE ONLY (`docs/NO_TRANSITIONAL_CODE.md` §2). Every row stored before keeps NULL or the default,
-- which is what a run that is not a message, a conversation and a placement store.
--
-- LOCK AND COST. One transaction, with every migration pending beside it: ACCESS EXCLUSIVE on `runs`,
-- `chat_sessions`, `transcript_entries`, `llm_usage`, `connection_calls`, `spaces` and
-- `space_packages` until commit, so their reads and writes wait. No table is rewritten: the columns
-- and the dropped CHECKs are catalog-only. `runs` is scanned by its CHECKs (one pass for both), its
-- foreign key and the build of its two indexes: one finds nothing to index, the other,
-- `idx_runs_space_started` without the messages, indexes every row; `transcript_entries` is read once by
-- its CHECK, detoasting nothing. The relaxed CHECKs accept every row the dropped ones accepted.
CREATE TABLE "assistant_proposals" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"package_id" text NOT NULL,
	"chat_session_id" text NOT NULL,
	"run_id" text NOT NULL,
	"changes" jsonb NOT NULL,
	"bases" jsonb NOT NULL,
	"reason" text,
	"status" text DEFAULT 'open' NOT NULL,
	"outcome" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_at" timestamp with time zone,
	CONSTRAINT "assistant_proposals_status_valid" CHECK (status IN ('open', 'applied', 'refused', 'out_of_date')),
	CONSTRAINT "assistant_proposals_decided_iff_answered" CHECK ((status = 'open') = (decided_at IS NULL))
);
--> statement-breakpoint
ALTER TABLE "spaces" ADD COLUMN "assistant_package_id" text;--> statement-breakpoint
ALTER TABLE "space_packages" ADD COLUMN "memory_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "chat_sessions" ADD COLUMN "head_run_id" text;--> statement-breakpoint
ALTER TABLE "chat_sessions" ADD COLUMN "model_id" text;--> statement-breakpoint
ALTER TABLE "chat_sessions" ADD COLUMN "generation" jsonb;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "platform_ceiling" jsonb;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "message_session_id" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "message_choices" jsonb;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "of_assistant" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "runs"
	DROP CONSTRAINT "runs_at_most_one_origin",
	ADD CONSTRAINT "runs_two_origins_is_root" CHECK (origin_run_id IS NULL OR origin_chat_session_id IS NULL OR root_run_id IS NULL),
	ADD CONSTRAINT "runs_choices_of_message" CHECK (message_choices IS NULL OR message_session_id IS NOT NULL);--> statement-breakpoint
ALTER TABLE "llm_usage" DROP CONSTRAINT "llm_usage_context_single";--> statement-breakpoint
ALTER TABLE "connection_calls" DROP CONSTRAINT "connection_calls_one_context";--> statement-breakpoint
ALTER TABLE "transcript_entries"
	DROP CONSTRAINT "transcript_entries_one_owner",
	ADD CONSTRAINT "transcript_entries_owned" CHECK (run_id IS NOT NULL OR chat_session_id IS NOT NULL);--> statement-breakpoint
ALTER TABLE "spaces" ADD CONSTRAINT "spaces_assistant_is_personal" CHECK (assistant_package_id IS NULL OR owner_user_id IS NOT NULL);--> statement-breakpoint
ALTER TABLE "spaces" ADD CONSTRAINT "spaces_assistant_package_id_packages_id_fk" FOREIGN KEY ("assistant_package_id") REFERENCES "public"."packages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_message_session_id_org_id_fk" FOREIGN KEY ("message_session_id","org_id") REFERENCES "public"."chat_sessions"("id","org_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_sessions" ADD CONSTRAINT "chat_sessions_head_run_id_org_id_fk" FOREIGN KEY ("head_run_id","org_id") REFERENCES "public"."runs"("id","org_id") ON DELETE SET NULL ("head_run_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assistant_proposals" ADD CONSTRAINT "assistant_proposals_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assistant_proposals" ADD CONSTRAINT "assistant_proposals_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assistant_proposals" ADD CONSTRAINT "assistant_proposals_chat_session_org_fk" FOREIGN KEY ("chat_session_id","org_id") REFERENCES "public"."chat_sessions"("id","org_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assistant_proposals" ADD CONSTRAINT "assistant_proposals_run_org_fk" FOREIGN KEY ("run_id","org_id") REFERENCES "public"."runs"("id","org_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_assistant_proposals_chat_session" ON "assistant_proposals" USING btree ("chat_session_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_assistant_proposals_run" ON "assistant_proposals" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "idx_assistant_proposals_org" ON "assistant_proposals" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "idx_assistant_proposals_user" ON "assistant_proposals" USING btree ("user_id");--> statement-breakpoint
DROP INDEX "idx_runs_space_started";--> statement-breakpoint
CREATE INDEX "idx_runs_space_started" ON "runs" USING btree ("space_id","started_at") WHERE "runs"."message_session_id" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_runs_message_session_started" ON "runs" USING btree ("message_session_id","started_at") WHERE "runs"."message_session_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_chat_sessions_head_run" ON "chat_sessions" USING btree ("head_run_id") WHERE "chat_sessions"."head_run_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_spaces_assistant_package" ON "spaces" USING btree ("assistant_package_id") WHERE "spaces"."assistant_package_id" IS NOT NULL;
