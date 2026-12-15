-- Drops the run proxy selection (#2666): the table `org_proxies` (its two foreign keys, two indexes
-- and `org_proxies_source_valid` go with it), `organizations.default_proxy_id`,
-- `org_package_settings.proxy_id`, `space_packages.proxy_id`, `package_schedules.proxy_id_override`
-- and `runs.proxy_label`. The only upstream route is now the instance's `PROXY_URL`; nothing reads
-- these columns any more.
--
-- The first statement refuses to apply, applying nothing, while a proxy, a selection, a
-- `proxies:read|write|delete` grant or a proxy credential recorded by a `proxy.created` /
-- `proxy.updated` audit event is left: each condition is `retiredCondition()` of script `0073`
-- verbatim. Run scripts/migration/0073-retire-run-proxy-selection.ts, dry run first, then
-- `--apply` (app stopped, `pg_dump` taken), then migrate again.
--
-- DATA LOSS. `runs.proxy_label` is dropped with its values: the run history keeps everything else,
-- not the label of the proxy a past run left through. Script `0073` leaves it untouched; a
-- `pg_dump` is its only copy.
--
-- LOCK AND COST. One transaction. Each refusal condition scans its table up to the first matching
-- row (the whole table when none matches: no index covers these columns, `runs` is not read;
-- `audit_events` is read through `idx_audit_events_resource`, its proxy events only); a table
-- holding one is scanned again to count it for the message. `DROP TABLE` takes ACCESS
-- EXCLUSIVE on `org_proxies`, empty by then, and drops its foreign keys to `organizations` and
-- `user` under a lock on those tables held until commit. Each `DROP COLUMN` is a catalog-only change:
-- no table rewrite, ACCESS EXCLUSIVE on `organizations`, `org_package_settings`, `space_packages`,
-- `package_schedules` and `runs` held only from its statement until commit.
DO $$
DECLARE
  left_over text := concat_ws(', ',
    CASE WHEN EXISTS (SELECT 1 FROM org_proxies)
      THEN 'org_proxies: ' || (SELECT count(*) FROM org_proxies) END,
    CASE WHEN EXISTS (SELECT 1 FROM organizations WHERE default_proxy_id IS NOT NULL)
      THEN 'organizations.default_proxy_id: ' || (SELECT count(*) FROM organizations WHERE default_proxy_id IS NOT NULL) END,
    CASE WHEN EXISTS (SELECT 1 FROM org_package_settings WHERE proxy_id IS NOT NULL)
      THEN 'org_package_settings.proxy_id: ' || (SELECT count(*) FROM org_package_settings WHERE proxy_id IS NOT NULL) END,
    CASE WHEN EXISTS (SELECT 1 FROM space_packages WHERE proxy_id IS NOT NULL)
      THEN 'space_packages.proxy_id: ' || (SELECT count(*) FROM space_packages WHERE proxy_id IS NOT NULL) END,
    CASE WHEN EXISTS (SELECT 1 FROM package_schedules WHERE proxy_id_override IS NOT NULL)
      THEN 'package_schedules.proxy_id_override: ' || (SELECT count(*) FROM package_schedules WHERE proxy_id_override IS NOT NULL) END,
    CASE WHEN EXISTS (SELECT 1 FROM api_keys WHERE scopes && ARRAY['proxies:read', 'proxies:write', 'proxies:delete']::text[])
      THEN 'api_keys.scopes: ' || (SELECT count(*) FROM api_keys WHERE scopes && ARRAY['proxies:read', 'proxies:write', 'proxies:delete']::text[]) END,
    CASE WHEN EXISTS (SELECT 1 FROM oauth_clients WHERE scopes && ARRAY['proxies:read', 'proxies:write', 'proxies:delete']::text[])
      THEN 'oauth_clients.scopes: ' || (SELECT count(*) FROM oauth_clients WHERE scopes && ARRAY['proxies:read', 'proxies:write', 'proxies:delete']::text[]) END,
    CASE WHEN EXISTS (SELECT 1 FROM oauth_clients WHERE client_credentials_scopes && ARRAY['proxies:read', 'proxies:write', 'proxies:delete']::text[])
      THEN 'oauth_clients.client_credentials_scopes: ' || (SELECT count(*) FROM oauth_clients WHERE client_credentials_scopes && ARRAY['proxies:read', 'proxies:write', 'proxies:delete']::text[]) END,
    CASE WHEN EXISTS (SELECT 1 FROM oauth_consents WHERE scopes && ARRAY['proxies:read', 'proxies:write', 'proxies:delete']::text[])
      THEN 'oauth_consents.scopes: ' || (SELECT count(*) FROM oauth_consents WHERE scopes && ARRAY['proxies:read', 'proxies:write', 'proxies:delete']::text[]) END,
    CASE WHEN EXISTS (SELECT 1 FROM oauth_refresh_tokens WHERE scopes && ARRAY['proxies:read', 'proxies:write', 'proxies:delete']::text[])
      THEN 'oauth_refresh_tokens.scopes: ' || (SELECT count(*) FROM oauth_refresh_tokens WHERE scopes && ARRAY['proxies:read', 'proxies:write', 'proxies:delete']::text[]) END,
    CASE WHEN EXISTS (SELECT 1 FROM oauth_access_tokens WHERE scopes && ARRAY['proxies:read', 'proxies:write', 'proxies:delete']::text[])
      THEN 'oauth_access_tokens.scopes: ' || (SELECT count(*) FROM oauth_access_tokens WHERE scopes && ARRAY['proxies:read', 'proxies:write', 'proxies:delete']::text[]) END,
    CASE WHEN EXISTS (SELECT 1 FROM space_roles WHERE permissions && ARRAY['proxies:read', 'proxies:write', 'proxies:delete']::text[])
      THEN 'space_roles.permissions: ' || (SELECT count(*) FROM space_roles WHERE permissions && ARRAY['proxies:read', 'proxies:write', 'proxies:delete']::text[]) END,
    CASE WHEN EXISTS (SELECT 1 FROM cli_refresh_tokens WHERE scope ~ '(^|\s)proxies:(read|write|delete)(\s|$)')
      THEN 'cli_refresh_tokens.scope: ' || (SELECT count(*) FROM cli_refresh_tokens WHERE scope ~ '(^|\s)proxies:(read|write|delete)(\s|$)') END,
    CASE WHEN EXISTS (SELECT 1 FROM device_codes WHERE scope ~ '(^|\s)proxies:(read|write|delete)(\s|$)')
      THEN 'device_codes.scope: ' || (SELECT count(*) FROM device_codes WHERE scope ~ '(^|\s)proxies:(read|write|delete)(\s|$)') END,
    CASE WHEN EXISTS (SELECT 1 FROM audit_events WHERE resource_type = 'proxy' AND action IN ('proxy.created', 'proxy.updated') AND (before->>'url' ~ '^(\s*[A-Za-z][A-Za-z0-9+.-]*:[/\\]*)[^/\\?#]*@' OR after->>'url' ~ '^(\s*[A-Za-z][A-Za-z0-9+.-]*:[/\\]*)[^/\\?#]*@'))
      THEN 'audit_events.url: ' || (SELECT count(*) FROM audit_events WHERE resource_type = 'proxy' AND action IN ('proxy.created', 'proxy.updated') AND (before->>'url' ~ '^(\s*[A-Za-z][A-Za-z0-9+.-]*:[/\\]*)[^/\\?#]*@' OR after->>'url' ~ '^(\s*[A-Za-z][A-Za-z0-9+.-]*:[/\\]*)[^/\\?#]*@')) END
  );
BEGIN
  IF left_over <> '' THEN
    RAISE EXCEPTION 'the run proxy selection is still stored (%): run scripts/migration/0073-retire-run-proxy-selection.ts, dry run first, then --apply (app stopped, pg_dump taken), then migrate again',
      left_over;
  END IF;
END $$;--> statement-breakpoint
DROP TABLE "org_proxies";--> statement-breakpoint
ALTER TABLE "organizations" DROP COLUMN "default_proxy_id";--> statement-breakpoint
ALTER TABLE "org_package_settings" DROP COLUMN "proxy_id";--> statement-breakpoint
ALTER TABLE "space_packages" DROP COLUMN "proxy_id";--> statement-breakpoint
ALTER TABLE "package_schedules" DROP COLUMN "proxy_id_override";--> statement-breakpoint
ALTER TABLE "runs" DROP COLUMN "proxy_label";
