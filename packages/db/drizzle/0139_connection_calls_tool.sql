-- `connection_calls` records what an MCP exchange was: `mcp_method` (its JSON-RPC method), and for a
-- `tools/call`, `tool_name` (the upstream tool) and `tool_error` (whether the tool failed), which a
-- CHECK holds to that method.
--
-- SHAPE ONLY (`docs/NO_TRANSITIONAL_CODE.md` §2). Rows recorded before this migration keep the three
-- NULL. The columns are catalog-only; the CHECK scans the journal once. The pending migrations run in
-- one transaction: its ACCESS EXCLUSIVE lock holds the journal's reads and writes until the last of
-- them commits.
--
-- ROLLBACK: a previous build ignores the three columns, and what it writes leaves them NULL.
ALTER TABLE "connection_calls" ADD COLUMN "mcp_method" text;--> statement-breakpoint
ALTER TABLE "connection_calls" ADD COLUMN "tool_name" text;--> statement-breakpoint
ALTER TABLE "connection_calls" ADD COLUMN "tool_error" boolean;--> statement-breakpoint
ALTER TABLE "connection_calls" ADD CONSTRAINT "connection_calls_tool_on_tools_call" CHECK ((tool_name IS NULL AND tool_error IS NULL) OR mcp_method IS NOT DISTINCT FROM 'tools/call');
