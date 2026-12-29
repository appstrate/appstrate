-- 0154 — `runs.authored_fields`: the input fields that the person's own dashboard request carried,
-- which they read back whatever their role. A run created before this migration keeps NULL (not
-- recorded). Catalog-only: ACCESS EXCLUSIVE on `runs` until commit, no scan.
ALTER TABLE "runs" ADD COLUMN "authored_fields" text[];
