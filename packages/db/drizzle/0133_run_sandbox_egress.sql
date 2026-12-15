-- `runs.sandbox_egress`: the network ceiling (`SANDBOX_EGRESS`) a run's sandbox started under.
-- NULL = the run had no sandbox, or predates the column (no backfill).
--
-- LOCK AND COST. The nullable `ADD COLUMN` without a default is catalog-only: no table rewrite,
-- ACCESS EXCLUSIVE on `runs` held only for the instant of the statement. `runs` is a potentially
-- large table: the CHECK is added NOT VALID (no scan) and validated by the next statement, whose
-- full scan takes only SHARE UPDATE EXCLUSIVE, so reads and writes of `runs` continue meanwhile.
ALTER TABLE "runs" ADD COLUMN "sandbox_egress" text;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_sandbox_egress_valid" CHECK (sandbox_egress IS NULL OR sandbox_egress IN ('open', 'integrations')) NOT VALID;--> statement-breakpoint
ALTER TABLE "runs" VALIDATE CONSTRAINT "runs_sandbox_egress_valid";
