-- The stall watchdog sweeps active runs with an open sink. A run hosted in the platform process has
-- no sink expiry, so the index follows the run's status instead of that column.
DROP INDEX "idx_runs_stall_sweep";--> statement-breakpoint
CREATE INDEX "idx_runs_stall_sweep" ON "runs" USING btree ("last_heartbeat_at") WHERE "runs"."sink_closed_at" IS NULL AND "runs"."status" IN ('pending', 'running');