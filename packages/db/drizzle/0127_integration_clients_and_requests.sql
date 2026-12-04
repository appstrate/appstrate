-- 0127 — integration OAuth clients and connection requests (#2562, phase O).
--
-- `integration_oauth_clients`: an adopting row now carries `client_id` NULL instead of `''` (O5).
-- The CHECK `ioc_system_xor_own` is re-stated for NULL, and the rows `0122` wrote with `''` are
-- rewritten in the same file, before the CHECK validates them (a constraint precondition,
-- NO_TRANSITIONAL_CODE.md §2). `last_refresh_error` / `last_refresh_error_at` keep the RFC 6749
-- error code of the last refresh a client or its request made fail (O10).
-- `space_packages.oauth_client_defaults` gains a shape CHECK: an object of string values (O6).
-- `connection_request_recipients` records the answer: `fulfilled_at` and the covering connection
-- (O1). No backfill: NULL = not recorded.
-- `notifications`: one unread `credential_needs_reconnection` notice per (recipient, connection)
-- (K5). Notices written before `connection_id` was recorded carry a NULL key and never conflict.
--
-- LOCK AND COST. One transaction. `integration_oauth_clients` and `space_packages` take ACCESS
-- EXCLUSIVE and are scanned once each by their CHECK (both small: one row per client, one per
-- placement). The unique index on `notifications` takes SHARE and reads the whole table once.
ALTER TABLE "integration_oauth_clients" DROP CONSTRAINT "ioc_system_xor_own";--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" ALTER COLUMN "client_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" ADD COLUMN "last_refresh_error" text;--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" ADD COLUMN "last_refresh_error_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "connection_request_recipients" ADD COLUMN "fulfilled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "connection_request_recipients" ADD COLUMN "fulfilled_connection_id" uuid;--> statement-breakpoint
ALTER TABLE "connection_request_recipients" ADD CONSTRAINT "connection_request_recipients_fulfilled_connection_fk" FOREIGN KEY ("fulfilled_connection_id") REFERENCES "public"."integration_connections"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_notifications_credential_dead_unread" ON "notifications" USING btree ("recipient_type","recipient_id",("payload"->>'connection_id')) WHERE "notifications"."type" = 'credential_needs_reconnection' AND "notifications"."read_at" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_connection_request_recipients_connection" ON "connection_request_recipients" USING btree ("fulfilled_connection_id") WHERE "connection_request_recipients"."fulfilled_connection_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "space_packages" ADD CONSTRAINT "space_packages_oauth_client_defaults_shape" CHECK (jsonb_typeof("space_packages"."oauth_client_defaults") = 'object' AND NOT jsonb_path_exists("space_packages"."oauth_client_defaults", '$.* ? (@.type() <> "string")'));--> statement-breakpoint
UPDATE "integration_oauth_clients" SET "client_id" = NULL WHERE "system_client_ref" IS NOT NULL AND "client_id" = '';--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" ADD CONSTRAINT "ioc_system_xor_own" CHECK (("integration_oauth_clients"."system_client_ref" IS NULL AND "integration_oauth_clients"."client_id" IS NOT NULL AND "integration_oauth_clients"."client_id" <> '') OR ("integration_oauth_clients"."system_client_ref" IS NOT NULL AND "integration_oauth_clients"."client_id" IS NULL AND "integration_oauth_clients"."client_secret_encrypted" = '' AND "integration_oauth_clients"."token_endpoint_auth_method" IS NULL AND "integration_oauth_clients"."redirect_uri" IS NULL AND NOT "integration_oauth_clients"."auto_provisioned"));
