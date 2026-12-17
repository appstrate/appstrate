-- A conversation's read-state watermarks point into its transcript (#2715): `transcript_entries.id`
-- positions, no longer `chat_messages.seq`. Renamed in place, no backfill: the values carried over
-- are still `chat_messages.seq` pointers until the conversation conversion script of
-- `scripts/migration/` rewrites them with the conversations' entries.
--
-- LOCK AND COST. Two catalog renames under ACCESS EXCLUSIVE on `chat_sessions`, no rewrite.
ALTER TABLE "chat_sessions" RENAME COLUMN "last_assistant_seq" TO "last_answer_entry_id";--> statement-breakpoint
ALTER TABLE "chat_sessions" RENAME COLUMN "last_read_seq" TO "last_read_entry_id";
