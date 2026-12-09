-- A personal space derives what it reaches from its owner's team spaces, so offers and OAuth
-- clients no longer name it: `all_personal_spaces` is dropped from both, and `org_package_offers`
-- loses `all_team_spaces` too, the presence of the row meaning "offered to every team space".
-- The two CHECKs that read the dropped column are rewritten on `all_team_spaces` alone.
ALTER TABLE "integration_oauth_clients" DROP CONSTRAINT "ioc_default_reaches_all";--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" DROP CONSTRAINT "ioc_auto_reaches_all";--> statement-breakpoint
ALTER TABLE "org_package_offers" DROP CONSTRAINT "org_package_offers_reaches_a_space";--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" DROP COLUMN "all_personal_spaces";--> statement-breakpoint
ALTER TABLE "org_package_offers" DROP COLUMN "all_personal_spaces";--> statement-breakpoint
ALTER TABLE "org_package_offers" DROP COLUMN "all_team_spaces";--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" ADD CONSTRAINT "ioc_default_reaches_all" CHECK (NOT "integration_oauth_clients"."is_default" OR "integration_oauth_clients"."all_team_spaces");--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" ADD CONSTRAINT "ioc_auto_reaches_all" CHECK (NOT "integration_oauth_clients"."auto_provisioned" OR "integration_oauth_clients"."all_team_spaces");