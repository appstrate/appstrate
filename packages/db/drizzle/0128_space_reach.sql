-- Offers and OAuth clients name their reach on the same two axes (#2569): `personal_spaces` and
-- `all_team_spaces`, a client also reaching the team spaces it chose one by one.
-- An offer: `on_by_default` maps to `all` + `all_team_spaces`, so no row is rewritten; the
-- `available` mode has no image under the new rule. A connection's `share_all_spaces` becomes
-- `all_team_spaces`. An org-tier client (space_id NULL) is homed in its org's default space and
-- reaches every space, which is what it served.
-- The first statement refuses to apply while an `available` offer, an unflagged system offer row,
-- a platform client adopted both by an organization and by its default space, a space-tier
-- auto-provisioned client or a space-tier default client remains. Run
-- `scripts/migration/0069-prepare-offer-reach.ts --apply`, then
-- `scripts/migration/0070-prepare-oauth-client-homes.ts --apply`, first, with this release, on the
-- database still at the previous schema; the two client shapes name their own script in the error.
-- LOCK AND COST. One transaction, ACCESS EXCLUSIVE on `org_package_offers` (small),
-- `integration_connections` (through the two RENAMEs, no row rewritten) and
-- `integration_oauth_clients` (a few rows per organization: the homing UPDATE rewrites each once,
-- its indexes are rebuilt) until commit; `integration_oauth_client_spaces` is created empty.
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
  duplicate_adoptions bigint := (
    SELECT count(*) FROM "integration_oauth_clients" org_row
    JOIN "spaces" s ON s.org_id = org_row.org_id AND s.is_default
    JOIN "integration_oauth_clients" space_row
      ON space_row.org_id = org_row.org_id
     AND space_row.space_id = s.id
     AND space_row.integration_package_id = org_row.integration_package_id
     AND space_row.auth_key = org_row.auth_key
     AND space_row.system_client_ref = org_row.system_client_ref
    WHERE org_row.space_id IS NULL AND org_row.system_client_ref IS NOT NULL
  );
  space_auto_clients bigint := (
    SELECT count(*) FROM "integration_oauth_clients" WHERE "space_id" IS NOT NULL AND "auto_provisioned"
  );
  space_default_clients bigint := (
    SELECT count(*) FROM "integration_oauth_clients" WHERE "space_id" IS NOT NULL AND "is_default"
  );
BEGIN
  IF available_offers > 0 OR unflagged_rows > 0 THEN
    RAISE EXCEPTION '% offer(s) in the retired mode available, % system offer row(s) not flagged placed_by_offer: run scripts/migration/0069-prepare-offer-reach.ts --apply with this release (app stopped), then migrate again',
      available_offers, unflagged_rows;
  END IF;
  IF duplicate_adoptions > 0 THEN
    RAISE EXCEPTION '% platform client(s) adopted by both an organization and its default space: run scripts/migration/0070-prepare-oauth-client-homes.ts --apply with this release (app stopped), then migrate again',
      duplicate_adoptions;
  END IF;
  IF space_auto_clients > 0 THEN
    RAISE EXCEPTION '% auto-provisioned OAuth client(s) still in a space tier, and an auto-provisioned client reaches every space: run scripts/migration/0043-promote-auto-clients-to-org.ts --apply with the previous release (v1.0.0-beta.74, app stopped; this release no longer carries the script), then migrate again',
      space_auto_clients;
  END IF;
  IF space_default_clients > 0 THEN
    RAISE EXCEPTION '% OAuth client(s) in a space tier still flagged default, and a default reaches every space: run scripts/migration/0065-explicit-oauth-client-defaults.ts --apply with this release (app stopped), then migrate again',
      space_default_clients;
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
ALTER TABLE "integration_connections" RENAME CONSTRAINT "integration_connections_share_all_spaces_org_scoped_user" TO "integration_connections_all_team_spaces_org_scoped_user";--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" DROP CONSTRAINT "integration_oauth_clients_space_id_spaces_id_fk";--> statement-breakpoint
DROP INDEX "idx_ioc_one_org_default";--> statement-breakpoint
DROP INDEX "idx_ioc_one_auto";--> statement-breakpoint
DROP INDEX "idx_ioc_one_adoption";--> statement-breakpoint
DROP INDEX "idx_integration_oauth_clients_lookup";--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" RENAME COLUMN "space_id" TO "home_space_id";--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" ADD COLUMN "personal_spaces" text DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" ADD COLUMN "all_team_spaces" boolean DEFAULT false NOT NULL;--> statement-breakpoint
UPDATE "integration_oauth_clients" c
SET "home_space_id" = s.id, "personal_spaces" = 'all', "all_team_spaces" = true
FROM "spaces" s
WHERE c."home_space_id" IS NULL AND s.org_id = c.org_id AND s.is_default;--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" ALTER COLUMN "home_space_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" ALTER COLUMN "personal_spaces" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" ALTER COLUMN "all_team_spaces" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" ADD CONSTRAINT "ioc_personal_spaces_known" CHECK (personal_spaces IN ('none', 'all'));--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" ADD CONSTRAINT "ioc_default_reaches_all" CHECK (NOT "integration_oauth_clients"."is_default" OR ("integration_oauth_clients"."personal_spaces" = 'all' AND "integration_oauth_clients"."all_team_spaces"));--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" ADD CONSTRAINT "ioc_auto_reaches_all" CHECK (NOT "integration_oauth_clients"."auto_provisioned" OR ("integration_oauth_clients"."personal_spaces" = 'all' AND "integration_oauth_clients"."all_team_spaces"));--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" ADD CONSTRAINT "ioc_home_space_org_fk" FOREIGN KEY ("home_space_id","org_id") REFERENCES "public"."spaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_ioc_id_org_id" ON "integration_oauth_clients" USING btree ("id","org_id");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_ioc_one_org_default" ON "integration_oauth_clients" USING btree ("org_id","integration_package_id","auth_key") WHERE "integration_oauth_clients"."is_default";--> statement-breakpoint
CREATE UNIQUE INDEX "idx_ioc_one_auto" ON "integration_oauth_clients" USING btree ("org_id","integration_package_id","auth_key",coalesce("issuer", '')) WHERE "integration_oauth_clients"."auto_provisioned";--> statement-breakpoint
CREATE UNIQUE INDEX "idx_ioc_one_adoption" ON "integration_oauth_clients" USING btree ("org_id","home_space_id","integration_package_id","auth_key","system_client_ref") WHERE "integration_oauth_clients"."system_client_ref" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_integration_oauth_clients_lookup" ON "integration_oauth_clients" USING btree ("home_space_id","integration_package_id","auth_key");--> statement-breakpoint
CREATE TABLE "integration_oauth_client_spaces" (
	"client_id" uuid NOT NULL,
	"space_id" text NOT NULL,
	"org_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "integration_oauth_client_spaces_pk" PRIMARY KEY("client_id","space_id")
);
--> statement-breakpoint
ALTER TABLE "integration_oauth_client_spaces" ADD CONSTRAINT "iocs_client_org_fk" FOREIGN KEY ("client_id","org_id") REFERENCES "public"."integration_oauth_clients"("id","org_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_oauth_client_spaces" ADD CONSTRAINT "iocs_space_org_fk" FOREIGN KEY ("space_id","org_id") REFERENCES "public"."spaces"("id","org_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_iocs_space" ON "integration_oauth_client_spaces" USING btree ("space_id");
