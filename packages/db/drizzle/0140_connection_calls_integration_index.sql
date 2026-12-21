-- One integration's calls over a period, in the spaces read: the usage aggregate and the unused-access
-- read of an integration.
--
-- SHAPE ONLY (`docs/NO_TRANSITIONAL_CODE.md` §2). The build holds a SHARE lock on the journal: its
-- writes wait for one scan and sort of the table.
--
-- ROLLBACK: a previous build ignores the index.
CREATE INDEX "idx_connection_calls_integration" ON "connection_calls" USING btree ("space_id","integration_id","created_at");
