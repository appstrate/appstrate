-- Validates `notifications_type_valid`, which `0117`, `0121` and `0124` re-stated `NOT VALID` while
-- `scripts/migration/0059-personal-space-audience.ts` had to delete the retired `package_shared`
-- notices first. That script shipped with v1.0.0-beta.72, and the boot refusal that waited for it is
-- gone: this release requires that it has run (upgrade floor, #1787). A database that still holds
-- `package_shared` rows comes from below that floor; the batch stops here with the remedy rather
-- than on the bare constraint violation.
--
-- LOCK AND COST. `VALIDATE CONSTRAINT` takes SHARE UPDATE EXCLUSIVE on `notifications` (reads and
-- writes continue) and scans the table once; the guard before it scans the same rows. Both scale
-- with the notification count. A database where `0059` already validated the constraint scans
-- again and changes nothing.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM notifications WHERE type = 'package_shared') THEN
    RAISE EXCEPTION
      'notifications still holds package_shared rows: scripts/migration/0059-personal-space-audience.ts has not run on this database. Upgrade to v1.0.0-beta.74 first, run 0059 there with --apply, then upgrade to this release (upgrade floor).';
  END IF;
END $$;--> statement-breakpoint
ALTER TABLE "notifications" VALIDATE CONSTRAINT "notifications_type_valid";
