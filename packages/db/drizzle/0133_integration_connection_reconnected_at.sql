-- When the owner last re-acquired a connection's credential (a reconnect, a scope step-up), written
-- by the reconnect write alone. DDL only: NULL means no reconnect recorded, which every existing row
-- already satisfies.
ALTER TABLE "integration_connections" ADD COLUMN "reconnected_at" timestamp with time zone;
