-- `connection_calls` records what an MCP exchange was, and the action of the run a call was made for
-- (`packages/db/src/schema/connection-calls.ts`). The index serves the reads of one integration over a
-- period, in the spaces read.
--
-- SHAPE ONLY (`docs/NO_TRANSITIONAL_CODE.md` §2). Rows recorded before this migration keep the four
-- columns NULL. They are catalog-only; each CHECK scans the journal once, and the index build scans and
-- sorts it. The pending migrations run in one transaction: the ACCESS EXCLUSIVE lock of the first
-- ALTER holds the journal's reads and writes until the last of them commits.
--
-- ROLLBACK: a previous build ignores the columns and the index, and what it writes leaves the columns
-- NULL.
ALTER TABLE "connection_calls" ADD COLUMN "mcp_method" text;--> statement-breakpoint
ALTER TABLE "connection_calls" ADD COLUMN "tool_name" text;--> statement-breakpoint
ALTER TABLE "connection_calls" ADD COLUMN "tool_error" boolean;--> statement-breakpoint
ALTER TABLE "connection_calls" ADD COLUMN "tool_call_id" text;--> statement-breakpoint
ALTER TABLE "connection_calls" ADD CONSTRAINT "connection_calls_tool_on_tools_call" CHECK ((tool_name IS NULL AND tool_error IS NULL) OR mcp_method IS NOT DISTINCT FROM 'tools/call');--> statement-breakpoint
ALTER TABLE "connection_calls" ADD CONSTRAINT "connection_calls_tool_call_in_run" CHECK (tool_call_id IS NULL OR run_id IS NOT NULL);--> statement-breakpoint
CREATE INDEX "idx_connection_calls_integration" ON "connection_calls" USING btree ("space_id","integration_id","created_at");
