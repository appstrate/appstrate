-- An offer to the organization now names its AUDIENCE, and reaching a space means being active
-- there: `on_by_default` reaches every space, `on_for_admins` the personal spaces of the
-- organization's owners and admins (#2569). The `available` mode (placed, off until the space
-- switches it on) is gone.
--
-- The rows that exist are rewritten before the CHECK is re-stated (a constraint precondition,
-- NO_TRANSITIONAL_CODE.md §2): an `available` offer becomes `on_by_default`. A space that had
-- switched such an offer on, or off, holds a `space_packages` row saying so, and a row always wins,
-- so those spaces keep their answer; a space with no row sees the package become active.
--
-- LOCK AND COST. One transaction, one small table scanned once by the UPDATE and once by the CHECK.
ALTER TABLE "org_package_offers" DROP CONSTRAINT "org_package_offers_mode_known";--> statement-breakpoint
UPDATE "org_package_offers" SET "mode" = 'on_by_default' WHERE "mode" = 'available';--> statement-breakpoint
ALTER TABLE "org_package_offers" ADD CONSTRAINT "org_package_offers_mode_known" CHECK (mode IN ('on_for_admins', 'on_by_default'));
