-- 0123 — an invitee can decline a pending invitation (#2519): `invitation_status` gains
-- 'declined', a terminal state written by `POST /api/me/invitations/{token}/decline`. No
-- existing value means it: 'cancelled' is the inviter withdrawing, 'expired' the clock.
-- Catalog-only. A later migration must not use 'declined' (DML, DEFAULT, CHECK): drizzle
-- applies every pending migration in one transaction, and Postgres refuses a value added to
-- an existing enum in the transaction that added it.
ALTER TYPE "public"."invitation_status" ADD VALUE 'declined';
