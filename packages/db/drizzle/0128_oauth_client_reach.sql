-- An OAuth client belongs to a home space and reaches spaces on two axes (personal spaces, team
-- spaces: all or chosen), as packages and connections do. An org-tier client (space_id NULL) is
-- homed in its org's default space and reaches every space, which is what it served.
DO $$
DECLARE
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
    SELECT count(*) FROM "integration_oauth_clients" WHERE auto_provisioned AND space_id IS NOT NULL
  );
  space_defaults bigint := (
    SELECT count(*) FROM "integration_oauth_clients" WHERE is_default AND space_id IS NOT NULL
  );
BEGIN
  IF space_defaults > 0 THEN
    RAISE EXCEPTION '% space client(s) still flagged default: run scripts/migration/0065-explicit-oauth-client-defaults.ts --apply on the previous release (app stopped), then migrate again',
      space_defaults;
  END IF;
  IF duplicate_adoptions > 0 OR space_auto_clients > 0 THEN
    RAISE EXCEPTION '% platform client(s) adopted by both an organization and its default space, % auto-provisioned client(s) at a space tier: run scripts/migration/0070-prepare-oauth-client-homes.ts --apply on the previous release (app stopped), then migrate again',
      duplicate_adoptions, space_auto_clients;
  END IF;
END $$;--> statement-breakpoint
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
