-- `transcript_entries.entry`: `json` in place of `jsonb`, so an entry keeps its keys in the order
-- they were written.
-- SHAPE ONLY (`docs/NO_TRANSITIONAL_CODE.md` §2). The content of every row is unchanged; a row
-- stored before this migration keeps the order `jsonb` gave its keys.
-- LOCK AND COST. ACCESS EXCLUSIVE on `transcript_entries` until commit: its reads and writes wait.
-- The table and its indexes are rewritten, so it takes time and free disk in proportion to its size.
ALTER TABLE "transcript_entries" ALTER COLUMN "entry" SET DATA TYPE json;
