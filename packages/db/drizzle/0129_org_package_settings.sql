-- The organization level of a package's settings, which every space inherits (#2542).
-- DDL only: a new, empty table.
CREATE TABLE "org_package_settings" (
	"org_id" uuid NOT NULL,
	"package_id" text NOT NULL,
	"model_id" text,
	"generation_config" jsonb,
	"proxy_id" text,
	"run_size" text,
	"block_user_connections" boolean DEFAULT false NOT NULL,
	"input_values" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "org_package_settings_org_id_package_id_pk" PRIMARY KEY("org_id","package_id"),
	CONSTRAINT "org_package_settings_run_size_valid" CHECK (run_size IS NULL OR run_size IN ('s', 'm', 'l', 'xl'))
);
--> statement-breakpoint
ALTER TABLE "org_package_settings" ADD CONSTRAINT "org_package_settings_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_package_settings" ADD CONSTRAINT "org_package_settings_package_id_packages_id_fk" FOREIGN KEY ("package_id") REFERENCES "public"."packages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_org_package_settings_package_id" ON "org_package_settings" USING btree ("package_id");
