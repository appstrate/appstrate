-- `runs.tool_call_count`: how many tool calls a run's assistant messages carry (#2774).
--
-- SHAPE ONLY (`docs/NO_TRANSITIONAL_CODE.md` §2). A run created before this migration keeps NULL,
-- "not recorded", and is never counted.
--
-- LOCK AND COST. The column is catalog-only: no rewrite, no scan. ACCESS EXCLUSIVE on `runs` until
-- the transaction of the pending migrations commits.
ALTER TABLE "runs" ADD COLUMN "tool_call_count" integer;
