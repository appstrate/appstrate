-- Integration OAuth clients, connection requests and model connections (#2562).
--
-- `integration_oauth_clients`: an adopting row carries `client_id` NULL instead of `''`; the rows
-- `0122` wrote with `''` are rewritten before `ioc_system_xor_own` is re-stated (a constraint
-- precondition, NO_TRANSITIONAL_CODE.md §2). `last_refresh_error[_at]` keep the RFC 6749 error of
-- the last failed refresh, set and cleared together (`ioc_refresh_error_dated`).
-- `space_packages.oauth_client_defaults` gains a shape CHECK: an object of string values.
-- `connection_request_recipients` records when a recipient's request was fulfilled (`fulfilled_at`).
-- `notifications`: one unread `credential_needs_reconnection` notice per (recipient, connection). A
-- notice without `connection_id` (every one written before this release) has a NULL key and never
-- conflicts, so the index builds on existing rows.
-- `model_provider_credentials.suspended_at` / `suspended_by`: a row already suspended gets its
-- `updated_at` as the date, before the CHECK validates (§2 again); `suspended_by` stays NULL.
-- `runs.model_connection_label`: the connection's label at launch. No backfill: NULL = not recorded.
--
-- LOCK AND COST. One transaction. The CHECKs scan `integration_oauth_clients`, `space_packages` and
-- `model_provider_credentials` once each (small tables). The unique index reads `notifications` once.
-- `runs` gains a nullable column with no default: a catalog change, no rewrite.
ALTER TABLE "integration_oauth_clients" DROP CONSTRAINT "ioc_system_xor_own";--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" ALTER COLUMN "client_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" ADD COLUMN "last_refresh_error" text;--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" ADD COLUMN "last_refresh_error_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" ADD CONSTRAINT "ioc_refresh_error_dated" CHECK (("integration_oauth_clients"."last_refresh_error" IS NULL) = ("integration_oauth_clients"."last_refresh_error_at" IS NULL));--> statement-breakpoint
ALTER TABLE "connection_request_recipients" ADD COLUMN "fulfilled_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_notifications_credential_dead_unread" ON "notifications" USING btree ("recipient_type","recipient_id",("payload"->>'connection_id')) WHERE "notifications"."type" = 'credential_needs_reconnection' AND "notifications"."read_at" IS NULL;--> statement-breakpoint
ALTER TABLE "space_packages" ADD CONSTRAINT "space_packages_oauth_client_defaults_shape" CHECK (jsonb_typeof("space_packages"."oauth_client_defaults") = 'object' AND NOT jsonb_path_exists("space_packages"."oauth_client_defaults", '$.* ? (@.type() <> "string")'));--> statement-breakpoint
UPDATE "integration_oauth_clients" SET "client_id" = NULL WHERE "system_client_ref" IS NOT NULL AND "client_id" = '';--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" ADD CONSTRAINT "ioc_system_xor_own" CHECK (("integration_oauth_clients"."system_client_ref" IS NULL AND "integration_oauth_clients"."client_id" IS NOT NULL AND "integration_oauth_clients"."client_id" <> '') OR ("integration_oauth_clients"."system_client_ref" IS NOT NULL AND "integration_oauth_clients"."client_id" IS NULL AND "integration_oauth_clients"."client_secret_encrypted" = '' AND "integration_oauth_clients"."token_endpoint_auth_method" IS NULL AND "integration_oauth_clients"."redirect_uri" IS NULL AND NOT "integration_oauth_clients"."auto_provisioned"));--> statement-breakpoint
ALTER TABLE "model_provider_credentials" ADD COLUMN "suspended_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "model_provider_credentials" ADD COLUMN "suspended_by" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "model_connection_label" text;--> statement-breakpoint
ALTER TABLE "model_provider_credentials" ADD CONSTRAINT "model_provider_credentials_suspended_by_user_id_fk" FOREIGN KEY ("suspended_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_model_provider_credentials_suspended_by" ON "model_provider_credentials" USING btree ("suspended_by");--> statement-breakpoint
UPDATE "model_provider_credentials" SET "suspended_at" = "updated_at" WHERE "suspended";--> statement-breakpoint
ALTER TABLE "model_provider_credentials" ADD CONSTRAINT "model_provider_credentials_suspended_record" CHECK (suspended = (suspended_at IS NOT NULL));