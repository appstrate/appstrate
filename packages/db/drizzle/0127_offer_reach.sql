-- An offer to the organization names its reach on two independent axes instead of one `mode`
-- (#2569): `personal_spaces` (`none`, `admins`: personal spaces whose owner is an org owner or
-- admin, `all`) and `all_team_spaces` (every team space, present and future). A personal space only
-- ever receives a package through an offer; a team space can also be chosen by placement, which is
-- a `space_packages` row and not part of the offer. Reaching a space means placed AND active there;
-- the `available` mode (placed, off until the space switches it on) is gone. An offer reaching
-- nothing is no row, hence `org_package_offers_reaches_a_space`.
--
-- DATA EFFECT. Both released modes, `available` and `on_by_default`, reached every space of the
-- organization, so every existing row becomes `all` + `all_team_spaces`: the columns are added with
-- those DEFAULTs, which are dropped at once so every later insert states its reach. No row is
-- rewritten. An `available` offer becomes active in every space that holds no `space_packages` row
-- for it (a row always wins, so a space that had switched it on or off keeps its answer); the
-- release notes tell operators.
--
-- LOCK AND COST. One transaction holding ACCESS EXCLUSIVE on `org_package_offers`, a small table:
-- adding a column with a constant DEFAULT and dropping one touch the catalog only, and each CHECK
-- scans the table once.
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
