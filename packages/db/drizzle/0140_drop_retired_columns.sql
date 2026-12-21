-- Drops what no code reads or writes:
--   - the table `package_shares` (a share is a `space_packages` row);
--   - `model_provider_credentials.base_url_override`, `org_models.provider_id` and
--     `org_models.credential_id` (the endpoint, provider and connections are the configuration's);
--   - `org_models.source`, which only ever held 'custom';
--   - `package_versions.yanked` and `yanked_reason`, which no route ever set.
-- `config_id` becomes NOT NULL on `model_provider_credentials` and `org_models`: every connection
-- and every model has its configuration. `model_provider_pairings.config_id` stays nullable: a
-- pairing that creates its configuration carries none. A webhook delivery is
-- recorded once its attempt has ended, so `status` loses 'pending' and its default.
--
-- The first statement refuses to apply, applying nothing, while a stored row needs what this
-- removes, and its message says what to do:
--   - a `package_shares` row: `0048-fold-package-shares.ts --apply`, and a row without `config_id`:
--     `0062-model-configs.ts --apply`, both from the release tag v1.0.0-beta.75
--     (scripts/migration/README.md);
--   - a yanked version, which would become an ordinary one: remove the version;
--   - a 'pending' delivery: remove the row, an entry of the delivery history and nothing more.
--
-- LOCK AND COST. One transaction, ACCESS EXCLUSIVE until commit on `package_shares`,
-- `model_provider_credentials`, `org_models`, `package_versions` and `webhook_deliveries`, and on
-- `packages`, `spaces` and `user` while the foreign keys of `package_shares` go. The drops are
-- catalog-only. The refusal block scans each of the five tables, `SET NOT NULL` scans its two and
-- the new CHECK scans `webhook_deliveries`.
--
-- A replica of the previous release still serving fails with 42703 on every query that names a
-- dropped column (model and connection lists, version resolution, so launches too): stop the app
-- before migrating.
DO $$
DECLARE
  unfolded_shares bigint := (SELECT count(*) FROM "package_shares");
  unconfigured_credentials bigint := (
    SELECT count(*) FROM "model_provider_credentials" WHERE "config_id" IS NULL
  );
  unconfigured_models bigint := (SELECT count(*) FROM "org_models" WHERE "config_id" IS NULL);
  yanked_versions bigint := (SELECT count(*) FROM "package_versions" WHERE "yanked");
  yanked_example text := (
    SELECT "package_id" || ' ' || "version" FROM "package_versions" WHERE "yanked"
    ORDER BY "id" LIMIT 1
  );
  pending_deliveries bigint := (
    SELECT count(*) FROM "webhook_deliveries" WHERE "status" = 'pending'
  );
BEGIN
  IF unfolded_shares > 0 THEN
    RAISE EXCEPTION '% package share(s) remain in package_shares: run scripts/migration/0048-fold-package-shares.ts --apply from the release tag v1.0.0-beta.75 (app stopped), then migrate again',
      unfolded_shares;
  END IF;
  IF unconfigured_credentials > 0 OR unconfigured_models > 0 THEN
    RAISE EXCEPTION '% model connection(s) and % organization model(s) have no configuration (config_id): run scripts/migration/0062-model-configs.ts --apply from the release tag v1.0.0-beta.75 (app stopped), then migrate again',
      unconfigured_credentials, unconfigured_models;
  END IF;
  IF yanked_versions > 0 THEN
    RAISE EXCEPTION '% package version(s) are marked yanked in package_versions (first: %), and yanking no longer exists: with the release you are upgrading from, delete each of them from its version history, or set its yanked column to false to keep it, then migrate again',
      yanked_versions, yanked_example;
  END IF;
  IF pending_deliveries > 0 THEN
    RAISE EXCEPTION '% webhook deliver(y/ies) are stored as pending, a status no release writes: delete those rows of webhook_deliveries, which are history only, then migrate again',
      pending_deliveries;
  END IF;
END $$;--> statement-breakpoint
DROP TABLE "package_shares";--> statement-breakpoint
ALTER TABLE "org_models" DROP CONSTRAINT "org_models_source_valid";--> statement-breakpoint
ALTER TABLE "webhook_deliveries" DROP CONSTRAINT "webhook_deliveries_status_valid";--> statement-breakpoint
ALTER TABLE "model_provider_credentials" ALTER COLUMN "config_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "org_models" ALTER COLUMN "config_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ALTER COLUMN "status" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "model_provider_credentials" DROP COLUMN "base_url_override";--> statement-breakpoint
ALTER TABLE "org_models" DROP COLUMN "provider_id";--> statement-breakpoint
ALTER TABLE "org_models" DROP COLUMN "credential_id";--> statement-breakpoint
ALTER TABLE "org_models" DROP COLUMN "source";--> statement-breakpoint
ALTER TABLE "package_versions" DROP COLUMN "yanked";--> statement-breakpoint
ALTER TABLE "package_versions" DROP COLUMN "yanked_reason";--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_status_valid" CHECK (status IN ('success', 'failed'));
