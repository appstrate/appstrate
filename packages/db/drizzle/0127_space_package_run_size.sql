ALTER TABLE "space_packages" ADD COLUMN "run_size" text;--> statement-breakpoint
ALTER TABLE "space_packages" ADD CONSTRAINT "space_packages_run_size_valid" CHECK (run_size IS NULL OR run_size IN ('s', 'm', 'l', 'xl'));
