-- The organization's default connection set per integration, inherited by every team space holding
-- no default of its own (#2650). DDL only: a new, empty table.
CREATE TABLE "org_integration_defaults" (
	"org_id" uuid NOT NULL,
	"integration_package_id" text NOT NULL,
	"connection_ids" uuid[] NOT NULL,
	"enforce" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "org_integration_defaults_pk" PRIMARY KEY("org_id","integration_package_id"),
	CONSTRAINT "org_integration_defaults_connection_ids_cardinality" CHECK (cardinality(connection_ids) BETWEEN 1 AND 20)
);
--> statement-breakpoint
ALTER TABLE "org_integration_defaults" ADD CONSTRAINT "org_integration_defaults_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_integration_defaults" ADD CONSTRAINT "org_integration_defaults_integration_package_id_packages_id_fk" FOREIGN KEY ("integration_package_id") REFERENCES "public"."packages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_org_integration_defaults_integration_id" ON "org_integration_defaults" USING btree ("integration_package_id");--> statement-breakpoint
CREATE INDEX "idx_org_integration_defaults_connection_ids" ON "org_integration_defaults" USING gin ("connection_ids");
