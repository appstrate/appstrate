-- Drops the run proxy selection (#2666): the table `org_proxies` (its two foreign keys, two indexes
-- and `org_proxies_source_valid` go with it), `organizations.default_proxy_id`,
-- `org_package_settings.proxy_id`, `space_packages.proxy_id`, `package_schedules.proxy_id_override`
-- and `runs.proxy_label`.
--
-- The first statement refuses to apply, applying nothing, while a proxy or a selection is left:
-- each condition is `retiredCondition()` of script `0073` for its `GATED` entries, verbatim. Run
-- scripts/migration/0073-retire-run-proxy-selection.ts, dry run first, then `--apply` (app
-- stopped, `pg_dump` taken), then migrate again.
--
-- DATA LOSS. `runs.proxy_label` is dropped with its values: the run history keeps everything else,
-- not the label of the proxy a past run left through. Script `0073` leaves it untouched; a
-- `pg_dump` is its only copy.
--
-- LOCK AND COST. One transaction. Each refusal condition scans its table up to the first matching
-- row (the whole table when none matches: no index covers these columns, `runs` is not read); a
-- table holding one is scanned again to count it for the message. `DROP TABLE` takes ACCESS
-- EXCLUSIVE on `org_proxies`, empty by then, and drops its foreign keys to `organizations` and
-- `user` under a lock on those tables held until commit. Each `DROP COLUMN` is a catalog-only
-- change: no table rewrite, ACCESS EXCLUSIVE on `organizations`, `org_package_settings`, `space_packages`,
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
      THEN 'package_schedules.proxy_id_override: ' || (SELECT count(*) FROM package_schedules WHERE proxy_id_override IS NOT NULL) END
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
