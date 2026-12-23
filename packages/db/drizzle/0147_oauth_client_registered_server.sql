-- `integration_oauth_clients.registered_issuer` / `registered_token_origin`: the authorization server an
-- administrator entered a client's credentials for, which a connect, a code exchange and a refresh
-- compare with the one they would send them to.
--
-- SHAPE ONLY (`docs/NO_TRANSITIONAL_CODE.md` §2). A client saved before this migration keeps NULL,
-- "not recorded": it is refused nowhere until its credentials are saved again.
--
-- LOCK AND COST. The columns are catalog-only. The constraint scans `integration_oauth_clients`, one
-- row per registered client, under ACCESS EXCLUSIVE.
ALTER TABLE "integration_oauth_clients" ADD COLUMN "registered_issuer" text;--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" ADD COLUMN "registered_token_origin" text;--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" ADD CONSTRAINT "ioc_registered_server_is_manual" CHECK (("integration_oauth_clients"."registered_issuer" IS NULL AND "integration_oauth_clients"."registered_token_origin" IS NULL) OR ("integration_oauth_clients"."system_client_ref" IS NULL AND NOT "integration_oauth_clients"."auto_provisioned"));
