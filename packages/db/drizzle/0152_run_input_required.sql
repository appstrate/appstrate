-- 0152 — a run can end on a question to the person it serves (#2865): `run_status` gains
-- 'input_required', a terminal state that is neither a success nor a failure. It sorts beside
-- 'success', as in `runStatusValues`.
-- Catalog-only. A later migration must not use 'input_required' (DML, DEFAULT, CHECK, index
-- predicate): drizzle applies every pending migration in one transaction, and Postgres refuses a
-- value added to an existing enum in the transaction that added it. The rows are
-- `scripts/migration/0079-question-messages-input-required.ts`.
ALTER TYPE "public"."run_status" ADD VALUE 'input_required' BEFORE 'failed';
