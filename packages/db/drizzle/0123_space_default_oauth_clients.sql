-- 0123 — a space's default OAuth client is a row of its own: `integration_space_default_clients` names, per
-- (space, integration, auth), the client the space chose among its own and its org's. A space with no row
-- inherits the org default (`integration_oauth_clients.is_default`, which now flags org rows only), so the
-- partial unique `idx_ioc_one_default` over space rows goes. No row is written: scripts/migration/0065
-- turns the flags and the implicit "oldest client" fallbacks into explicit choices.
CREATE TABLE "integration_space_default_clients" (
	"org_id" uuid NOT NULL,
	"space_id" text NOT NULL,
	"integration_package_id" text NOT NULL,
	"auth_key" text NOT NULL,
	"client_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "integration_space_default_clients_pk" PRIMARY KEY("space_id","integration_package_id","auth_key")
);
--> statement-breakpoint
ALTER TABLE "integration_space_default_clients" ADD CONSTRAINT "isdc_org_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_space_default_clients" ADD CONSTRAINT "isdc_space_fk" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_space_default_clients" ADD CONSTRAINT "isdc_package_fk" FOREIGN KEY ("integration_package_id") REFERENCES "public"."packages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_space_default_clients" ADD CONSTRAINT "isdc_client_fk" FOREIGN KEY ("client_id") REFERENCES "public"."integration_oauth_clients"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_isdc_client" ON "integration_space_default_clients" USING btree ("client_id");--> statement-breakpoint
DROP INDEX "idx_ioc_one_default";
