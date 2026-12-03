-- 0125 — a space's default OAuth client is a choice on its placement row: `space_packages.oauth_client_defaults`
-- maps an auth key to the client the space chose among its own and its org's. A space with no entry inherits
-- the org default (`integration_oauth_clients.is_default`, which now flags org rows only), so the partial
-- unique `idx_ioc_one_default` over space rows goes. No entry is written: scripts/migration/0065 turns the
-- flags and the implicit "oldest client" fallbacks into explicit choices.
ALTER TABLE "space_packages" ADD COLUMN "oauth_client_defaults" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
DROP INDEX "idx_ioc_one_default";
