-- Drops `integration_oauth_clients.space_id` (a client's former space tier) and its foreign key.
--
-- No application code reads it: a client's reach is `all_team_spaces` and
-- `integration_oauth_client_spaces`. Script `0070` turned each former tier into reach and set the
-- column NULL. The first statement refuses to apply, applying nothing, while a row still names a
-- space there: run `0070-settle-space-reach.ts --apply` from the release tag v1.0.0-beta.75
-- (scripts/migration/README.md), then migrate again.
--
-- LOCK AND COST. One transaction. `DROP CONSTRAINT` of a foreign key and `DROP COLUMN` are
-- catalog-only changes: no table rewrite, ACCESS EXCLUSIVE on `integration_oauth_clients` (and
-- SHARE ROW EXCLUSIVE on `spaces` for the foreign key) held only for the instant of each statement
-- until commit. The refusal block counts `integration_oauth_clients` once.
DO $$
DECLARE
  unsettled_clients bigint := (
    SELECT count(*) FROM "integration_oauth_clients" WHERE "space_id" IS NOT NULL
  );
BEGIN
  IF unsettled_clients > 0 THEN
    RAISE EXCEPTION '% OAuth client(s) still hold a former space tier in integration_oauth_clients.space_id: run scripts/migration/0070-settle-space-reach.ts --apply from the release tag v1.0.0-beta.75 (app stopped), then migrate again',
      unsettled_clients;
  END IF;
END $$;--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" DROP CONSTRAINT "integration_oauth_clients_space_id_spaces_id_fk";--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" DROP COLUMN "space_id";
