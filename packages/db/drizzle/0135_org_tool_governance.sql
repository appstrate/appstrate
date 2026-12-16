-- The organization alone approves an integration's tools (#2695): `integration_tool_approvals`
-- loses `space_id`, its foreign key to `spaces`, and its unique constraint is rebuilt on
-- (org, package, tool, fingerprint). The review notice is one per (recipient, integration): its
-- partial unique index no longer keys on the space. `org_package_settings.tool_admission` is the
-- integration's rule for the tools a recorded listing shows that nobody decided on yet (NULL is
-- `review`, no backfill).
--
-- The first statement refuses to apply, applying nothing, while a space approval remains or while
-- two unread review notices of one recipient name the same integration (the new index could not
-- be built): run `bun scripts/migration/0073-org-tool-approvals.ts --apply` with this release (app
-- stopped), then migrate again.
-- A space approval is deleted, not folded into the organization's: its tool waits for the
-- organization's review (fail closed).
--
-- LOCK AND COST. One transaction. The refusal block scans `integration_tool_approvals` once and
-- the unread rows of `notifications` once. `DROP CONSTRAINT`, `DROP COLUMN` and `ADD COLUMN`
-- without a default are catalog-only; `ADD CONSTRAINT … UNIQUE` builds one index over
-- `integration_tool_approvals`, the `CHECK` scans `org_package_settings`, and the notice index is
-- built over the unread review notices: ACCESS EXCLUSIVE on `integration_tool_approvals` and
-- `org_package_settings`, SHARE on `notifications`, and SHARE ROW EXCLUSIVE on `spaces` (dropping
-- the approvals' foreign key to it), until commit.
DO $$
DECLARE
  space_approvals bigint := (
    SELECT count(*) FROM "integration_tool_approvals" WHERE "space_id" IS NOT NULL
  );
  duplicate_notices bigint := (
    SELECT count(*) - count(DISTINCT ("recipient_type", "recipient_id", "payload"->>'packageId'))
    FROM "notifications"
    WHERE "type" = 'integration_tools_review' AND "read_at" IS NULL
  );
BEGIN
  IF space_approvals > 0 OR duplicate_notices > 0 THEN
    RAISE EXCEPTION '% space tool approval(s) and % duplicate unread tool review notice(s) remain: run scripts/migration/0073-org-tool-approvals.ts --apply with this release (app stopped), then migrate again',
      space_approvals, duplicate_notices;
  END IF;
END $$;--> statement-breakpoint
ALTER TABLE "integration_tool_approvals" DROP CONSTRAINT "uq_integration_tool_approvals";--> statement-breakpoint
ALTER TABLE "integration_tool_approvals" DROP CONSTRAINT "integration_tool_approvals_space_org_fk";--> statement-breakpoint
DROP INDEX "uq_notifications_tools_review_unread";--> statement-breakpoint
ALTER TABLE "org_package_settings" ADD COLUMN "tool_admission" text;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_notifications_tools_review_unread" ON "notifications" USING btree ("recipient_type","recipient_id",("payload"->>'packageId')) WHERE "notifications"."type" = 'integration_tools_review' AND "notifications"."read_at" IS NULL;--> statement-breakpoint
ALTER TABLE "integration_tool_approvals" DROP COLUMN "space_id";--> statement-breakpoint
ALTER TABLE "integration_tool_approvals" ADD CONSTRAINT "uq_integration_tool_approvals" UNIQUE("org_id","package_id","tool_name","fingerprint");--> statement-breakpoint
ALTER TABLE "org_package_settings" ADD CONSTRAINT "org_package_settings_tool_admission_valid" CHECK (tool_admission IS NULL OR tool_admission IN ('review', 'read_only', 'auto'));
