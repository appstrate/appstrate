-- Offers and OAuth clients name their reach on two axes, `all_personal_spaces` and `all_team_spaces`
-- (#2569, #2578): `org_package_offers.mode` becomes the two booleans, `share_all_spaces` becomes
-- `all_team_spaces`, and an OAuth client reaches spaces instead of belonging to a tier. Every
-- existing client gets both axes; script `0070` turns a space-tier client (`space_id` set) into the
-- reach of that one space before the app starts (the boot guard refuses until it has).
-- The first statement refuses to apply, applying nothing, while a row breaks a clause below: run
-- script `0069` first, then migrate again (scripts/migration/README.md, "0069").
-- One transaction; ACCESS EXCLUSIVE on the three tables it alters until commit (small, no row
-- rewritten).
DO $$
DECLARE
  available_offers bigint := (SELECT count(*) FROM "org_package_offers" WHERE "mode" = 'available');
  duplicate_adoptions bigint := (
    SELECT coalesce(sum(n - 1), 0) FROM (
      SELECT count(*) AS n FROM "integration_oauth_clients"
      WHERE "system_client_ref" IS NOT NULL
      GROUP BY "org_id", "integration_package_id", "auth_key", "system_client_ref"
    ) adoptions
  );
  space_client_connections bigint := (
    SELECT count(*) FROM "integration_connections" c
    JOIN "integration_oauth_clients" o
      ON o.id::text = c.client_ref AND o.org_id = c.org_id AND o.space_id = c.space_id
    WHERE c.user_id IS NOT NULL
  );
  space_auto_clients bigint := (
    SELECT count(*) FROM "integration_oauth_clients" WHERE "space_id" IS NOT NULL AND "auto_provisioned"
  );
  space_default_clients bigint := (
    SELECT count(*) FROM "integration_oauth_clients" WHERE "space_id" IS NOT NULL AND "is_default"
  );
  auto_default_clients bigint := (
    SELECT count(*) FROM "integration_oauth_clients" WHERE "auto_provisioned" AND "is_default"
  );
BEGIN
  IF space_auto_clients > 0 OR space_default_clients > 0 THEN
    RAISE EXCEPTION '% auto-provisioned and % default OAuth client(s) in a space tier: this database is below the upgrade floor v1.0.0-beta.74 with its data scripts run (0043 and 0065, at tag v1.0.0-beta.74)',
      space_auto_clients, space_default_clients;
  END IF;
  IF available_offers > 0 OR duplicate_adoptions > 0 OR space_client_connections > 0 OR auto_default_clients > 0 THEN
    RAISE EXCEPTION '% offer(s) in the retired mode available, % platform client adoption(s) beside another of the same client in their organization, % member connection(s) scoped to the space whose client minted them, % auto-provisioned client(s) flagged default: run scripts/migration/0069-prepare-space-reach.ts --apply with this release (app stopped), then migrate again',
      available_offers, duplicate_adoptions, space_client_connections, auto_default_clients;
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
DROP INDEX "idx_ioc_one_org_default";--> statement-breakpoint
DROP INDEX "idx_ioc_one_auto";--> statement-breakpoint
DROP INDEX "idx_ioc_one_adoption";--> statement-breakpoint
DROP INDEX "idx_integration_oauth_clients_lookup";--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" ADD COLUMN "all_personal_spaces" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" ADD COLUMN "all_team_spaces" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" ALTER COLUMN "all_personal_spaces" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" ALTER COLUMN "all_team_spaces" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" ADD CONSTRAINT "ioc_default_reaches_all" CHECK (NOT "integration_oauth_clients"."is_default" OR ("integration_oauth_clients"."all_personal_spaces" AND "integration_oauth_clients"."all_team_spaces"));--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" ADD CONSTRAINT "ioc_auto_reaches_all" CHECK (NOT "integration_oauth_clients"."auto_provisioned" OR ("integration_oauth_clients"."all_personal_spaces" AND "integration_oauth_clients"."all_team_spaces"));--> statement-breakpoint
CREATE UNIQUE INDEX "uq_ioc_id_org_id" ON "integration_oauth_clients" USING btree ("id","org_id");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_ioc_one_org_default" ON "integration_oauth_clients" USING btree ("org_id","integration_package_id","auth_key") WHERE "integration_oauth_clients"."is_default";--> statement-breakpoint
CREATE UNIQUE INDEX "idx_ioc_one_auto" ON "integration_oauth_clients" USING btree ("org_id","integration_package_id","auth_key",coalesce("issuer", '')) WHERE "integration_oauth_clients"."auto_provisioned";--> statement-breakpoint
CREATE UNIQUE INDEX "idx_ioc_one_adoption" ON "integration_oauth_clients" USING btree ("org_id","integration_package_id","auth_key","system_client_ref") WHERE "integration_oauth_clients"."system_client_ref" IS NOT NULL;--> statement-breakpoint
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
