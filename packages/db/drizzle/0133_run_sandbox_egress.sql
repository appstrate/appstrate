-- `runs.sandbox_egress`: NULL = no sandbox runner requested a network, or predates the column.
-- Catalog-only ADD COLUMN; the CHECK is validated apart, its scan under SHARE UPDATE EXCLUSIVE only.
ALTER TABLE "runs" ADD COLUMN "sandbox_egress" text;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_sandbox_egress_valid" CHECK (sandbox_egress IS NULL OR sandbox_egress IN ('open', 'closed')) NOT VALID;--> statement-breakpoint
ALTER TABLE "runs" VALIDATE CONSTRAINT "runs_sandbox_egress_valid";
