-- Scope sets and connection requests (#2506), plus one notification kind, `connection_requested`
-- (the CHECK re-stated, plus one unread notice per request).
--
-- The kind CHECK is re-stated `NOT VALID`, as `0117` and `0121` left it: on a database where
-- `scripts/migration/0059-personal-space-audience.ts` has not run yet, `package_shared` rows still
-- sit in `notifications` and must not abort the batch. `0126` validates it.
--
-- LOCK AND COST. Drizzle runs this file in ONE transaction. The new tables are empty. On
-- `notifications`, the CHECK swap takes ACCESS EXCLUSIVE until the batch commits but scans nothing
-- (`NOT VALID`); the partial unique index takes SHARE and reads the whole table once, so its cost
-- scales with the notification count (one row per notice, no retention).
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
CREATE INDEX "idx_integration_scope_sets_created_by" ON "integration_scope_sets" USING btree ("created_by") WHERE "integration_scope_sets"."created_by" IS NOT NULL;--> statement-breakpoint
CREATE TABLE "connection_request_recipients" (
	"request_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"declined_at" timestamp with time zone,
	CONSTRAINT "connection_request_recipients_request_id_user_id_pk" PRIMARY KEY("request_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "connection_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"space_id" text NOT NULL,
	"package_id" text NOT NULL,
	"auth_key" text NOT NULL,
	"scope_set_id" uuid NOT NULL,
	"message" text,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_type_valid";--> statement-breakpoint
ALTER TABLE "connection_request_recipients" ADD CONSTRAINT "connection_request_recipients_request_fk" FOREIGN KEY ("request_id") REFERENCES "public"."connection_requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connection_request_recipients" ADD CONSTRAINT "connection_request_recipients_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connection_requests" ADD CONSTRAINT "connection_requests_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connection_requests" ADD CONSTRAINT "connection_requests_package_id_packages_id_fk" FOREIGN KEY ("package_id") REFERENCES "public"."packages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connection_requests" ADD CONSTRAINT "connection_requests_scope_set_id_integration_scope_sets_id_fk" FOREIGN KEY ("scope_set_id") REFERENCES "public"."integration_scope_sets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connection_requests" ADD CONSTRAINT "connection_requests_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connection_requests" ADD CONSTRAINT "connection_requests_space_org_fk" FOREIGN KEY ("space_id","org_id") REFERENCES "public"."spaces"("id","org_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_connection_request_recipients_user" ON "connection_request_recipients" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_connection_requests_list" ON "connection_requests" USING btree ("org_id","space_id","package_id");--> statement-breakpoint
CREATE INDEX "idx_connection_requests_package" ON "connection_requests" USING btree ("package_id");--> statement-breakpoint
CREATE INDEX "idx_connection_requests_scope_set" ON "connection_requests" USING btree ("scope_set_id");--> statement-breakpoint
CREATE INDEX "idx_connection_requests_created_by" ON "connection_requests" USING btree ("created_by") WHERE "connection_requests"."created_by" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_notifications_connection_requested_unread" ON "notifications" USING btree ("recipient_type","recipient_id",("payload"->>'request_id')) WHERE "notifications"."type" = 'connection_requested' AND "notifications"."read_at" IS NULL;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_type_valid" CHECK (type IN ('run_failed', 'agent_message', 'credential_needs_reconnection', 'integration_tools_review', 'connection_scopes_requested', 'connection_requested')) NOT VALID;