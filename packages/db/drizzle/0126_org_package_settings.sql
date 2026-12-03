-- 0126 — the organization's own settings for a package (`org_package_settings`): model, proxy, generation, input values and locks,
-- connection block. Every space where the package is placed inherits them; its own `space_packages` value wins.
CREATE TABLE "org_package_settings" (
	"org_id" uuid NOT NULL,
	"package_id" text NOT NULL,
	"input_settings" jsonb DEFAULT '{"values":{},"locked":[]}'::jsonb NOT NULL,
	"model_id" text,
	"generation_config" jsonb,
	"proxy_id" text,
	"block_user_connections" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "org_package_settings_org_id_package_id_pk" PRIMARY KEY("org_id","package_id")
);
--> statement-breakpoint
ALTER TABLE "org_package_settings" ADD CONSTRAINT "org_package_settings_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_package_settings" ADD CONSTRAINT "org_package_settings_package_id_packages_id_fk" FOREIGN KEY ("package_id") REFERENCES "public"."packages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_org_package_settings_package_id" ON "org_package_settings" USING btree ("package_id");