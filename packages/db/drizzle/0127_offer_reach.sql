-- An offer names its reach on two independent axes instead of one `mode` (#2569): `personal_spaces`
-- (`none`, `admins`, `all`) and `all_team_spaces`. `on_by_default` maps to `all` + `all_team_spaces`,
-- so no row is rewritten; the new columns' DEFAULTs are dropped at once.
-- The `available` mode has no image under the new rule: the first statement refuses to apply while
-- an `available` offer or an unflagged system offer row remains. Run
-- `scripts/migration/0069-prepare-offer-reach.ts --apply` first, with this release, on the database
-- still at the previous schema.
-- LOCK AND COST. One transaction, ACCESS EXCLUSIVE on `org_package_offers` (small) and, through the
-- two RENAMEs, on `integration_connections` until commit; no row is rewritten.
DO $$
DECLARE
  available_offers bigint := (SELECT count(*) FROM "org_package_offers" WHERE "mode" = 'available');
  unflagged_rows bigint := (
    SELECT count(*) FROM "space_packages" sp
    JOIN "packages" p ON p.id = sp.package_id
    JOIN "spaces" s ON s.id = sp.space_id
    WHERE NOT sp.placed_by_offer
      AND p.source = 'system'
      AND p.type = 'integration'
      AND s.owner_user_id IS NOT NULL
      AND p.home_space_id IS DISTINCT FROM s.id
      AND jsonb_typeof(p.draft_manifest -> '_meta' -> 'dev.appstrate/platform') IS DISTINCT FROM 'object'
  );
BEGIN
  IF available_offers > 0 OR unflagged_rows > 0 THEN
    RAISE EXCEPTION '% offer(s) in the retired mode available, % system offer row(s) not flagged placed_by_offer: run scripts/migration/0069-prepare-offer-reach.ts --apply with this release (app stopped), then migrate again',
      available_offers, unflagged_rows;
  END IF;
END $$;--> statement-breakpoint
ALTER TABLE "org_package_offers" ADD COLUMN "personal_spaces" text DEFAULT 'all' NOT NULL;--> statement-breakpoint
ALTER TABLE "org_package_offers" ADD COLUMN "all_team_spaces" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "org_package_offers" ALTER COLUMN "personal_spaces" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "org_package_offers" ALTER COLUMN "all_team_spaces" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "org_package_offers" DROP CONSTRAINT "org_package_offers_mode_known";--> statement-breakpoint
ALTER TABLE "org_package_offers" DROP COLUMN "mode";--> statement-breakpoint
ALTER TABLE "org_package_offers" ADD CONSTRAINT "org_package_offers_personal_spaces_known" CHECK (personal_spaces IN ('none', 'admins', 'all'));--> statement-breakpoint
ALTER TABLE "org_package_offers" ADD CONSTRAINT "org_package_offers_reaches_a_space" CHECK (personal_spaces <> 'none' OR all_team_spaces);--> statement-breakpoint
ALTER TABLE "integration_connections" RENAME COLUMN "share_all_spaces" TO "all_team_spaces";--> statement-breakpoint
ALTER TABLE "integration_connections" RENAME CONSTRAINT "integration_connections_share_all_spaces_org_scoped_user" TO "integration_connections_all_team_spaces_org_scoped_user";
