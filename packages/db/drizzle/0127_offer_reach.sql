-- An offer to the organization names its reach on two independent axes instead of one `mode`
-- (#2569): `personal_spaces` (`none`, `admins`: personal spaces whose owner is an org owner or
-- admin, `all`) and `all_team_spaces` (every team space, present and future). A team space can also
-- be chosen by placement, which is a `space_packages` row and not part of the offer. Reaching a space means placed AND active there;
-- the `available` mode (placed, off until the space switches it on) is gone. An offer reaching
-- nothing is no row, hence `org_package_offers_reaches_a_space`.
--
-- DATA EFFECT. Every released offer reached every space of the organization, and only
-- `on_by_default` activated the package there, so this mapping is `on_by_default` -> `all` +
-- `all_team_spaces` alone: the columns are added with those DEFAULTs, which are dropped at once so
-- every later insert states its reach. No row is rewritten. An `available` offer (placed, off where
-- the space holds no row) has no image under the new rule, so the first statement refuses to apply
-- while one remains, and the whole batch fails with nothing applied (likewise while an unflagged
-- offer row below remains): script
-- `scripts/migration/0069-prepare-offer-reach.ts`, run on the previous release, writes the
-- switched-off rows that keep each of those spaces off and turns the offer `on_by_default`; it
-- also sets `placed_by_offer` on the rows beta.74 wrote unflagged for a system package not active
-- by default in a personal space, which the release's retraction deletes as offer rows.
--
-- LOCK AND COST. One transaction holding ACCESS EXCLUSIVE on `org_package_offers`, a small table:
-- adding a column with a constant DEFAULT and dropping one touch the catalog only, and each CHECK
-- scans the table once. The two RENAMEs take ACCESS EXCLUSIVE on `integration_connections` (read by
-- every run) until commit; they rewrite no row, so the hold is the transaction's length.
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
    RAISE EXCEPTION '% offer(s) in the retired mode available, % system offer row(s) not flagged placed_by_offer: run scripts/migration/0069-prepare-offer-reach.ts --apply on the previous release (app stopped), then migrate again',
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
