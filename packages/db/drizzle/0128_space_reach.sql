-- Offers and OAuth clients name their reach on the same two axes (#2569): `all_personal_spaces` and
-- `all_team_spaces`, a client also reaching the team spaces it chose one by one.
-- An offer: `on_by_default` maps to both axes true, so no row is rewritten; the
-- `available` mode has no image under the new rule. A connection's `share_all_spaces` becomes
-- `all_team_spaces`. An org-tier client (space_id NULL) is homed in its org's default space and
-- reaches every space, which is what it served.
-- The first statement refuses to apply while a row breaks a clause below: an `available` offer
-- (the `mode` drop), a platform client adopted both by an organization and by its default space
-- (`idx_ioc_one_adoption` once homed), a team space chosen one by one beside the team axis every
-- offer and `share_all_spaces` become (an explicit placement of an offered organization package
-- outside its home, a share of such a connection: beta.74 copied the flag into one per team space),
-- which `scripts/migration/0069-prepare-space-reach.ts --apply` fixes, run with this release on the
-- database still at the previous schema; a space-tier
-- auto-provisioned client (`ioc_auto_reaches_all`), which no release since beta.67 writes, so
-- only a database below the upgrade floor holds one; a space-tier default client
-- (`ioc_default_reaches_all`), which beta.74's `0065` clears.
-- The homing UPDATE also writes the axes: the CHECKs below need them on the org default and the
-- auto-provisioned clients, and once homed an org-tier client can no longer be told apart from a
-- client of the default space, so no later write could find the rows.
-- LOCK AND COST. One transaction, ACCESS EXCLUSIVE on `org_package_offers` (small),
-- `integration_connections` (through the two RENAMEs, no row rewritten) and
-- `integration_oauth_clients` (a few rows per organization: the homing UPDATE rewrites each once,
-- its indexes are rebuilt) until commit; `integration_oauth_client_spaces` is created empty.
DO $$
DECLARE
  available_offers bigint := (SELECT count(*) FROM "org_package_offers" WHERE "mode" = 'available');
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
  -- EXACTLY 0069's `AXIS_TEAM_PLACEMENT` and `AXIS_CONNECTION_SHARE`.
  axis_team_placements bigint := (
    SELECT count(*) FROM "space_packages" sp
    JOIN "packages" p ON p.id = sp.package_id
    JOIN "spaces" s ON s.id = sp.space_id
    WHERE NOT sp.placed_by_offer AND s.owner_user_id IS NULL
      AND p.home_space_id IS DISTINCT FROM s.id AND p.source <> 'system'
      AND EXISTS (SELECT 1 FROM "org_package_offers" o WHERE o.org_id = s.org_id AND o.package_id = p.id)
  );
  axis_connection_shares bigint := (
    SELECT count(*) FROM "integration_connection_shares" sh
    JOIN "integration_connections" c ON c.id = sh.connection_id
    JOIN "spaces" s ON s.id = sh.space_id
    WHERE c.share_all_spaces AND s.owner_user_id IS NULL
  );
  space_auto_clients bigint := (
    SELECT count(*) FROM "integration_oauth_clients" WHERE "space_id" IS NOT NULL AND "auto_provisioned"
  );
  space_default_clients bigint := (
    SELECT count(*) FROM "integration_oauth_clients" WHERE "space_id" IS NOT NULL AND "is_default"
  );
BEGIN
  IF available_offers > 0 OR duplicate_adoptions > 0 OR axis_team_placements > 0 OR axis_connection_shares > 0 THEN
    RAISE EXCEPTION '% offer(s) in the retired mode available, % platform client(s) adopted by both an organization and its default space, % explicit team placement(s) of an offered package, % team share(s) of a connection shared with all spaces: run scripts/migration/0069-prepare-space-reach.ts --apply with this release (app stopped), then migrate again',
      available_offers, duplicate_adoptions, axis_team_placements, axis_connection_shares;
  END IF;
  IF space_auto_clients > 0 THEN
    RAISE EXCEPTION '% auto-provisioned OAuth client(s) in a space tier, which no release since v1.0.0-beta.67 writes: this database is below the upgrade floor v1.0.0-beta.74 with the data scripts of every earlier release run',
      space_auto_clients;
  END IF;
  IF space_default_clients > 0 THEN
    RAISE EXCEPTION '% OAuth client(s) in a space tier still flagged default, and a default reaches every space: run scripts/migration/0065-explicit-oauth-client-defaults.ts --apply with this release (app stopped), then migrate again',
      space_default_clients;
  END IF;
END $$;--> statement-breakpoint
ALTER TABLE "org_package_offers" ADD COLUMN "all_personal_spaces" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "org_package_offers" ADD COLUMN "all_team_spaces" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "org_package_offers" ALTER COLUMN "all_personal_spaces" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "org_package_offers" ALTER COLUMN "all_team_spaces" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "org_package_offers" DROP CONSTRAINT "org_package_offers_mode_known";--> statement-breakpoint
ALTER TABLE "org_package_offers" DROP COLUMN "mode";--> statement-breakpoint
ALTER TABLE "org_package_offers" ADD CONSTRAINT "org_package_offers_reaches_a_space" CHECK (all_personal_spaces OR all_team_spaces);--> statement-breakpoint
ALTER TABLE "integration_connections" RENAME COLUMN "share_all_spaces" TO "all_team_spaces";--> statement-breakpoint
ALTER TABLE "integration_connections" RENAME CONSTRAINT "integration_connections_share_all_spaces_org_scoped_user" TO "integration_connections_all_team_spaces_org_scoped_user";--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" DROP CONSTRAINT "integration_oauth_clients_space_id_spaces_id_fk";--> statement-breakpoint
DROP INDEX "idx_ioc_one_org_default";--> statement-breakpoint
DROP INDEX "idx_ioc_one_auto";--> statement-breakpoint
DROP INDEX "idx_ioc_one_adoption";--> statement-breakpoint
DROP INDEX "idx_integration_oauth_clients_lookup";--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" RENAME COLUMN "space_id" TO "home_space_id";--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" ADD COLUMN "all_personal_spaces" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" ADD COLUMN "all_team_spaces" boolean DEFAULT false NOT NULL;--> statement-breakpoint
UPDATE "integration_oauth_clients" c
SET "home_space_id" = s.id, "all_personal_spaces" = true, "all_team_spaces" = true
FROM "spaces" s
WHERE c."home_space_id" IS NULL AND s.org_id = c.org_id AND s.is_default;--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" ALTER COLUMN "home_space_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" ALTER COLUMN "all_personal_spaces" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" ALTER COLUMN "all_team_spaces" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" ADD CONSTRAINT "ioc_default_reaches_all" CHECK (NOT "integration_oauth_clients"."is_default" OR ("integration_oauth_clients"."all_personal_spaces" AND "integration_oauth_clients"."all_team_spaces"));--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" ADD CONSTRAINT "ioc_auto_reaches_all" CHECK (NOT "integration_oauth_clients"."auto_provisioned" OR ("integration_oauth_clients"."all_personal_spaces" AND "integration_oauth_clients"."all_team_spaces"));--> statement-breakpoint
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
