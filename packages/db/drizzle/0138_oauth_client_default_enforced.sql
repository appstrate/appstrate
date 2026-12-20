-- An organization can enforce its default OAuth client (#2536): `default_enforced` on the row flagged
-- `is_default` makes every space of the organization connect through it, whatever the space chose.
ALTER TABLE "integration_oauth_clients" ADD COLUMN "default_enforced" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "integration_oauth_clients" ADD CONSTRAINT "ioc_enforced_is_default" CHECK (NOT "integration_oauth_clients"."default_enforced" OR "integration_oauth_clients"."is_default");
