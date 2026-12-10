-- Drops `integration_connections.shared_space_ids` and its two CHECKs, records the launch size on
-- `runs`, and adds the `connection_out_of_client_reach` schedule disabled reason.
--
-- `shared_space_ids` was read only by script `0044` and its boot guard entry (both gone with
-- this release): shares live in `integration_connection_shares`. The first statement refuses to
-- apply, applying nothing, while a row still holds an entry the script has not copied: run
-- `0044 --apply` from the release tag v1.0.0-beta.74 (scripts/migration/README.md), then migrate
-- again. Both CHECKs (`integration_connections_end_user_not_shared`,
-- `integration_connections_space_shares_own`) constrain that column alone and go with it.
-- `runs.run_size`: the workload size the run's plan was sized to at launch. NULL = not recorded
-- (no backfill).
--
-- LOCK AND COST. One transaction. `DROP COLUMN` and the nullable `ADD COLUMN` without a default
-- are catalog-only changes: no table rewrite, ACCESS EXCLUSIVE on `integration_connections` and
-- `runs` held only for the instant of each statement until commit. The refusal block counts
-- `integration_connections` once. `runs` is a potentially large table: the CHECK is added
-- NOT VALID (no scan) and validated by the next statement, whose full scan of `runs` takes only
-- SHARE UPDATE EXCLUSIVE, so reads and writes of `runs` continue meanwhile. `ALTER TYPE ... ADD
-- VALUE` rewrites nothing.
DO $$
DECLARE
  uncopied_shares bigint := (
    SELECT count(*) FROM "integration_connections" WHERE cardinality("shared_space_ids") > 0
  );
BEGIN
  IF uncopied_shares > 0 THEN
    RAISE EXCEPTION '% connection(s) still hold space ids in integration_connections.shared_space_ids: run scripts/migration/0044-connection-shares.ts --apply from the release tag v1.0.0-beta.74 (app stopped), then migrate again',
      uncopied_shares;
  END IF;
END $$;--> statement-breakpoint
ALTER TABLE "integration_connections" DROP CONSTRAINT "integration_connections_end_user_not_shared";--> statement-breakpoint
ALTER TABLE "integration_connections" DROP CONSTRAINT "integration_connections_space_shares_own";--> statement-breakpoint
ALTER TABLE "integration_connections" DROP COLUMN "shared_space_ids";--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "run_size" text;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_run_size_valid" CHECK (run_size IS NULL OR run_size IN ('s', 'm', 'l', 'xl')) NOT VALID;--> statement-breakpoint
ALTER TABLE "runs" VALIDATE CONSTRAINT "runs_run_size_valid";--> statement-breakpoint
ALTER TYPE "public"."schedule_disabled_reason" ADD VALUE 'connection_out_of_client_reach';
