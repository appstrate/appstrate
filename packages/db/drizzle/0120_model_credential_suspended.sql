-- A model connection can be suspended (#2470): it serves no call until resumed.
-- No DML: the default states every existing row as not suspended.
-- LOCKS: short ACCESS EXCLUSIVE; a constant default rewrites no row.
ALTER TABLE "model_provider_credentials" ADD COLUMN "suspended" boolean DEFAULT false NOT NULL;
