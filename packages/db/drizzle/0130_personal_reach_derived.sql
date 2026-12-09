-- A personal space derives what it reaches from its owner's team spaces, so offers and OAuth
-- clients no longer name it: `all_personal_spaces` is dropped from both, and `org_package_offers`
-- loses `all_team_spaces` too, the presence of the row now meaning "offered to every team space".
-- The two CHECKs that read the dropped column are rewritten on `all_team_spaces` alone.
-- The first statement refuses to apply, applying nothing, while an offer reaches no team space (a
-- personal-only offer, which only exists on databases that ran main since #2573): run script `0071`
-- first, then migrate again (scripts/migration/README.md, "0071").
-- One transaction; ACCESS EXCLUSIVE on the two tables it alters until commit (small, no row
-- rewritten).
DO $$
DECLARE
  personal_only_offers bigint := (SELECT count(*) FROM "org_package_offers" WHERE NOT "all_team_spaces");
BEGIN
  IF personal_only_offers > 0 THEN
    RAISE EXCEPTION '% offer(s) reach no team space: run scripts/migration/0071-drop-personal-only-offers.ts --apply with this release (app stopped), then migrate again',
      personal_only_offers;
  END IF;
END $$;--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" DROP CONSTRAINT "ioc_default_reaches_all";--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" DROP CONSTRAINT "ioc_auto_reaches_all";--> statement-breakpoint
ALTER TABLE "org_package_offers" DROP CONSTRAINT "org_package_offers_reaches_a_space";--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" DROP COLUMN "all_personal_spaces";--> statement-breakpoint
ALTER TABLE "org_package_offers" DROP COLUMN "all_personal_spaces";--> statement-breakpoint
ALTER TABLE "org_package_offers" DROP COLUMN "all_team_spaces";--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" ADD CONSTRAINT "ioc_default_reaches_all" CHECK (NOT "integration_oauth_clients"."is_default" OR "integration_oauth_clients"."all_team_spaces");--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" ADD CONSTRAINT "ioc_auto_reaches_all" CHECK (NOT "integration_oauth_clients"."auto_provisioned" OR "integration_oauth_clients"."all_team_spaces");