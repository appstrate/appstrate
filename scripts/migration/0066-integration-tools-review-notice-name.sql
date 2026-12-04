-- 0066 — the `display_name` key of an `integration_tools_review` notice's payload becomes
-- `integration_name`, the key the other integration notices use and the only one the web reads.
-- Display only: run AFTER the release, no start-up guard. Idempotent; a row holding both keys ends
-- with the `display_name` value. One sequential scan of `notifications`. Rows: UNMEASURED.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';

WITH renamed AS (
  UPDATE notifications
  SET payload = (payload - 'display_name') || jsonb_build_object('integration_name', payload -> 'display_name')
  WHERE type = 'integration_tools_review' AND payload ? 'display_name'
  RETURNING 1
)
SELECT count(*) AS notices_renamed FROM renamed;
COMMIT;
