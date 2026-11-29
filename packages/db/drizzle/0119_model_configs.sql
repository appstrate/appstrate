-- Model configurations (#2451): a model belongs to a configuration, not to a credential.
-- Adds `model_configs` and a nullable `config_id` (composite FK `(config_id, org_id)`, tenant-bound)
-- on connections, models and pairings. No DML: `scripts/migration/0062-model-configs.ts` fills
-- `config_id`; a follow-up release sets it NOT NULL and drops the retired columns.
-- Dropped: the alias CHECK, the credential/provider composite FK and its index, and the two
-- per-binding unique indexes (replaced by one per configuration and model id).
-- LOCKS: short ACCESS EXCLUSIVE per ALTER; new columns are nullable with no default.
CREATE TABLE "model_configs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"provider_id" text NOT NULL,
	"label" text NOT NULL,
	"base_url" text,
	"provided_by" text DEFAULT 'organization' NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_model_configs_endpoint" UNIQUE NULLS NOT DISTINCT("org_id","provider_id","base_url"),
	CONSTRAINT "model_configs_provided_by_valid" CHECK (provided_by IN ('organization', 'members'))
);
--> statement-breakpoint
ALTER TABLE "org_models" DROP CONSTRAINT "org_models_alias_bound";--> statement-breakpoint
ALTER TABLE "org_models" DROP CONSTRAINT "org_models_credential_provider_fk";
--> statement-breakpoint
DROP INDEX "uq_model_provider_credentials_id_provider_id";--> statement-breakpoint
DROP INDEX "uq_org_models_unaliased_binding";--> statement-breakpoint
DROP INDEX "uq_org_models_unbound";--> statement-breakpoint
ALTER TABLE "org_models" ALTER COLUMN "provider_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "model_provider_credentials" ADD COLUMN "config_id" uuid;--> statement-breakpoint
ALTER TABLE "model_provider_pairings" ADD COLUMN "config_id" uuid;--> statement-breakpoint
ALTER TABLE "org_models" ADD COLUMN "config_id" uuid;--> statement-breakpoint
ALTER TABLE "model_configs" ADD CONSTRAINT "model_configs_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_configs" ADD CONSTRAINT "model_configs_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_model_configs_org_id" ON "model_configs" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "idx_model_configs_created_by" ON "model_configs" USING btree ("created_by");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_model_configs_id_org_id" ON "model_configs" USING btree ("id","org_id");--> statement-breakpoint
ALTER TABLE "model_provider_credentials" ADD CONSTRAINT "model_provider_credentials_config_id_org_id_fk" FOREIGN KEY ("config_id","org_id") REFERENCES "public"."model_configs"("id","org_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_provider_pairings" ADD CONSTRAINT "model_provider_pairings_config_id_org_id_fk" FOREIGN KEY ("config_id","org_id") REFERENCES "public"."model_configs"("id","org_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_models" ADD CONSTRAINT "org_models_config_id_org_id_fk" FOREIGN KEY ("config_id","org_id") REFERENCES "public"."model_configs"("id","org_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_model_provider_credentials_config_id" ON "model_provider_credentials" USING btree ("config_id");--> statement-breakpoint
CREATE INDEX "idx_model_provider_pairings_config_id" ON "model_provider_pairings" USING btree ("config_id");--> statement-breakpoint
CREATE INDEX "idx_org_models_config_id" ON "org_models" USING btree ("config_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_org_models_config_model" ON "org_models" USING btree ("config_id","model_id") WHERE "org_models"."aliased" = false;