-- The organization's level of an agent's admin pin and of an integration's default connection set,
-- each inherited by every team space holding none of its own (#2650), and the space's level of that
-- default renamed after the level it holds. DDL only: two new, empty tables and renames.
CREATE TABLE "org_integration_pins" (
	"org_id" uuid NOT NULL,
	"package_id" text NOT NULL,
	"integration_package_id" text NOT NULL,
	"connection_ids" uuid[] NOT NULL,
	"allow_additional_connections" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "org_integration_pins_pk" PRIMARY KEY("org_id","package_id","integration_package_id"),
	CONSTRAINT "org_integration_pins_connection_ids_cardinality" CHECK (cardinality(connection_ids) BETWEEN 0 AND 20),
	CONSTRAINT "org_integration_pins_additions_need_imposed" CHECK (NOT allow_additional_connections OR cardinality(connection_ids) > 0)
);
--> statement-breakpoint
ALTER TABLE "org_integration_pins" ADD CONSTRAINT "org_integration_pins_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_integration_pins" ADD CONSTRAINT "org_integration_pins_package_id_packages_id_fk" FOREIGN KEY ("package_id") REFERENCES "public"."packages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_integration_pins" ADD CONSTRAINT "org_integration_pins_integration_package_id_packages_id_fk" FOREIGN KEY ("integration_package_id") REFERENCES "public"."packages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_org_integration_pins_package_id" ON "org_integration_pins" USING btree ("package_id");--> statement-breakpoint
CREATE INDEX "idx_org_integration_pins_integration_id" ON "org_integration_pins" USING btree ("integration_package_id");--> statement-breakpoint
CREATE INDEX "idx_org_integration_pins_connection_ids" ON "org_integration_pins" USING gin ("connection_ids");--> statement-breakpoint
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
CREATE INDEX "idx_org_integration_defaults_connection_ids" ON "org_integration_defaults" USING gin ("connection_ids");--> statement-breakpoint
ALTER TABLE "integration_org_defaults" RENAME TO "space_integration_defaults";--> statement-breakpoint
ALTER TABLE "space_integration_defaults" RENAME CONSTRAINT "integration_org_defaults_pkey" TO "space_integration_defaults_pkey";--> statement-breakpoint
ALTER TABLE "space_integration_defaults" RENAME CONSTRAINT "integration_org_defaults_space_id_spaces_id_fk" TO "space_integration_defaults_space_id_spaces_id_fk";--> statement-breakpoint
ALTER TABLE "space_integration_defaults" RENAME CONSTRAINT "integration_org_defaults_integration_package_id_packages_id_fk" TO "space_integration_defaults_integration_package_id_fk";--> statement-breakpoint
ALTER TABLE "space_integration_defaults" RENAME CONSTRAINT "integration_org_defaults_connection_ids_cardinality" TO "space_integration_defaults_connection_ids_cardinality";--> statement-breakpoint
ALTER INDEX "idx_integration_org_defaults_unique" RENAME TO "idx_space_integration_defaults_unique";--> statement-breakpoint
ALTER INDEX "idx_integration_org_defaults_connection_ids" RENAME TO "idx_space_integration_defaults_connection_ids";
