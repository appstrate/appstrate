-- 0153 — a webhook's package filter outlives its package: `webhooks.package_id` is the id alone, which
-- the API checks when it is written, instead of a foreign key. Catalog-only: ACCESS EXCLUSIVE on
-- `webhooks` and `packages` until commit.
ALTER TABLE "webhooks" DROP CONSTRAINT "webhooks_package_id_packages_id_fk";
