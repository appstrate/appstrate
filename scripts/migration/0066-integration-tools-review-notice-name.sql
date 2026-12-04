-- 0066 — rename the `display_name` key of an `integration_tools_review` notice's payload to
-- `integration_name`, the key the three other integration notices use. The payload is
-- returned verbatim by `GET /api/notifications`; the web reads only the new spelling, so an
-- unrenamed notice shows the integration's package id instead of its name.
-- Display only: run AFTER the release, no start-up guard. Idempotent: it rewrites only the rows
-- still holding `display_name`. A row holding both keys ends with `integration_name` set to the
-- `display_name` value (the right operand of `||` wins) and `display_name` removed; a row holding
-- only `integration_name` does not match.
-- Cost: one sequential scan of `notifications` (no index on the payload).
-- Rows: UNMEASURED — rehearse on a restored dump first (README requirement 4).

BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';

DO $$
BEGIN
  RAISE NOTICE 'before: % integration_tools_review notice(s) with display_name to rewrite',
    (SELECT count(*) FROM notifications
      WHERE type = 'integration_tools_review' AND payload ? 'display_name');
END $$;

UPDATE notifications
SET payload = (payload - 'display_name') || jsonb_build_object('integration_name', payload -> 'display_name')
WHERE type = 'integration_tools_review' AND payload ? 'display_name';

DO $$
BEGIN
  RAISE NOTICE 'after: % integration_tools_review notice(s) still with display_name (expected 0)',
    (SELECT count(*) FROM notifications
      WHERE type = 'integration_tools_review' AND payload ? 'display_name');
END $$;
COMMIT;
