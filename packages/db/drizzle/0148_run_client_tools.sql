-- `runs.client_tools`: the tools the calling application declared at the run's launch.
-- SHAPE ONLY (`docs/NO_TRANSITIONAL_CODE.md` §2). A run created before this migration keeps NULL,
-- which is what a run launched without client tools stores.
-- LOCK AND COST. Catalog-only: ACCESS EXCLUSIVE on `runs` until commit, no scan.
ALTER TABLE "runs" ADD COLUMN "client_tools" jsonb;
