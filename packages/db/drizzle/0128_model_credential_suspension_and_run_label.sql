-- 0128 — model connections record who suspended them, and a run keeps the label of its connection
-- (#2562, phase K).
--
-- `model_provider_credentials.suspended_at` / `suspended_by` (K3): written with `suspended`, cleared
-- on resume; `suspended` stays the authority, and the CHECK ties the date to it. A row suspended
-- before this migration gets its `updated_at` as the date, the closest stored fact, in the same
-- file before the CHECK validates (a constraint precondition, NO_TRANSITIONAL_CODE.md §2); its
-- `suspended_by` stays NULL (not recorded).
-- `runs.model_connection_label` (K4): the connection's label as it read at launch. No backfill:
-- NULL = not recorded.
--
-- LOCK AND COST. One transaction. `model_provider_credentials` takes ACCESS EXCLUSIVE and is
-- scanned once by its CHECK (small: one row per connection). `runs` gains a nullable column with no
-- default: a catalog change, no rewrite.
ALTER TABLE "model_provider_credentials" ADD COLUMN "suspended_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "model_provider_credentials" ADD COLUMN "suspended_by" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "model_connection_label" text;--> statement-breakpoint
ALTER TABLE "model_provider_credentials" ADD CONSTRAINT "model_provider_credentials_suspended_by_user_id_fk" FOREIGN KEY ("suspended_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_model_provider_credentials_suspended_by" ON "model_provider_credentials" USING btree ("suspended_by");--> statement-breakpoint
UPDATE "model_provider_credentials" SET "suspended_at" = "updated_at" WHERE "suspended";--> statement-breakpoint
ALTER TABLE "model_provider_credentials" ADD CONSTRAINT "model_provider_credentials_suspended_record" CHECK (suspended = (suspended_at IS NOT NULL));
