CREATE TABLE "integration_scope_sets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"package_id" text NOT NULL,
	"auth_key" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"scopes" text[] NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_integration_scope_sets_name" UNIQUE("org_id","package_id","auth_key","name")
);
--> statement-breakpoint
ALTER TABLE "integration_scope_sets" ADD CONSTRAINT "integration_scope_sets_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_scope_sets" ADD CONSTRAINT "integration_scope_sets_package_id_packages_id_fk" FOREIGN KEY ("package_id") REFERENCES "public"."packages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_scope_sets" ADD CONSTRAINT "integration_scope_sets_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_integration_scope_sets_package" ON "integration_scope_sets" USING btree ("package_id");--> statement-breakpoint
CREATE INDEX "idx_integration_scope_sets_created_by" ON "integration_scope_sets" USING btree ("created_by") WHERE "integration_scope_sets"."created_by" IS NOT NULL;