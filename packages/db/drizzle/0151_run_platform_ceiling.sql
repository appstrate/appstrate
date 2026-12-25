-- `runs.platform_ceiling`: the bounds under which a run holds Appstrate's own tools.
-- SHAPE ONLY (`docs/NO_TRANSITIONAL_CODE.md` §2). A run created before this migration keeps NULL,
-- which is what a run without those tools stores.
-- LOCK AND COST. Catalog-only: ACCESS EXCLUSIVE on `runs` until commit, no scan.
ALTER TABLE "runs" ADD COLUMN "platform_ceiling" jsonb;
