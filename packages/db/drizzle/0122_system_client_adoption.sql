-- An `integration_oauth_clients` row may ADOPT a client the deployment ships
-- (`SYSTEM_INTEGRATIONS`) instead of holding credentials of its own: `system_client_ref` names
-- it, and the row then carries no client id, secret, method or redirect URI
-- (`ioc_system_xor_own`). At most one adoption of a given system client per tier
-- (`idx_ioc_one_adoption`).
--
-- No row is written here. Every existing row has a NULL `system_client_ref`, so
-- `ioc_public_iff_no_secret`, re-stated with the adoption branch, reads them exactly as before,
-- and `ioc_system_xor_own` asks of them only a non-empty `client_id`, which the API has always
-- required.
ALTER TABLE "integration_oauth_clients" DROP CONSTRAINT "ioc_public_iff_no_secret";--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" ADD COLUMN "system_client_ref" text;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_ioc_one_adoption" ON "integration_oauth_clients" USING btree ("org_id",coalesce("space_id", ''),"integration_package_id","auth_key","system_client_ref") WHERE "integration_oauth_clients"."system_client_ref" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" ADD CONSTRAINT "ioc_system_xor_own" CHECK (("integration_oauth_clients"."system_client_ref" IS NULL AND "integration_oauth_clients"."client_id" <> '') OR ("integration_oauth_clients"."system_client_ref" IS NOT NULL AND "integration_oauth_clients"."client_id" = '' AND "integration_oauth_clients"."client_secret_encrypted" = '' AND "integration_oauth_clients"."token_endpoint_auth_method" IS NULL AND "integration_oauth_clients"."redirect_uri" IS NULL AND NOT "integration_oauth_clients"."auto_provisioned"));--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" ADD CONSTRAINT "ioc_public_iff_no_secret" CHECK ("integration_oauth_clients"."system_client_ref" IS NOT NULL OR ("integration_oauth_clients"."token_endpoint_auth_method" = 'none' AND "integration_oauth_clients"."client_secret_encrypted" = '') OR ("integration_oauth_clients"."token_endpoint_auth_method" IS DISTINCT FROM 'none' AND "integration_oauth_clients"."client_secret_encrypted" <> ''));