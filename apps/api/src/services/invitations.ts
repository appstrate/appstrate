// SPDX-License-Identifier: Apache-2.0

import { db } from "@appstrate/db/client";
import { orgInvitations, organizations, user, profiles } from "@appstrate/db/schema";
import type { SpaceAssignment } from "@appstrate/core/permissions";
import type { AssignableOrgRole } from "@appstrate/shared-types";
import { eq, and, or, lt, lte, gt, desc, notExists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { getEnv } from "@appstrate/env";
import { getAppConfig } from "../lib/app-config.ts";
import { sendEmail } from "./email.ts";
import { isUniqueViolation, isUuid, scopedWhere, type DbOrTx } from "../lib/db-helpers.ts";
import { ApiError, gone } from "../lib/errors.ts";

function generateToken(): string {
  return crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "");
}

/**
 * The (org, email) pair already has a valid pending invitation. Thrown by
 * {@link createInvitation}; the route maps it to 409 `invitation_already_pending`
 * and the UI sends the administrator to the existing invitation's editor —
 * extending it is how a second space is added, never a second token.
 */
export class InvitationAlreadyPendingError extends Error {
  constructor(readonly invitationId: string) {
    super("A pending invitation already exists for this email");
    this.name = "InvitationAlreadyPendingError";
  }
}

/**
 * One row is the whole lifecycle of a person's invitation into an org. A second
 * create for the same address therefore REFUSES rather than replacing: the old
 * behaviour (cancel every pending row, insert a fresh one) silently dropped the
 * first space assignment and invalidated a link already shared. Only an
 * expired-but-unswept pending row is cancelled here, so a fresh invitation can
 * follow an expired one without waiting for `expireOldInvitations()`.
 *
 * Two creates racing past the pre-check both reach the INSERT; the partial
 * unique index `uq_org_invitations_pending` (0056) lets exactly one through and
 * the loser's 23505 is mapped to the same error, so callers see one contract.
 */
export async function createInvitation({
  email,
  orgId,
  role,
  invitedBy,
  spaceAssignments,
}: {
  email: string;
  orgId: string;
  role: AssignableOrgRole;
  invitedBy: string;
  spaceAssignments: ReadonlyArray<SpaceAssignment>;
}) {
  const normalizedEmail = email.toLowerCase().trim();
  const token = generateToken();
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7 days

  const pendingForPair = scopedWhere(orgInvitations, {
    orgId,
    extra: [eq(orgInvitations.email, normalizedEmail), eq(orgInvitations.status, "pending")],
  });

  const invitation = await db
    .transaction(async (tx) => {
      const now = new Date();
      // Expired but not yet swept: a dead link, cancelled so the pair is free.
      await tx
        .update(orgInvitations)
        .set({ status: "cancelled" })
        .where(and(pendingForPair, lte(orgInvitations.expiresAt, now)));
      const [existing] = await tx
        .select({ id: orgInvitations.id })
        .from(orgInvitations)
        .where(and(pendingForPair, gt(orgInvitations.expiresAt, now)))
        .limit(1);
      if (existing) throw new InvitationAlreadyPendingError(existing.id);

      const [created] = await tx
        .insert(orgInvitations)
        .values({
          token,
          email: normalizedEmail,
          orgId,
          role,
          invitedBy,
          spaceAssignments,
          expiresAt,
        })
        .returning();
      if (!created) throw new Error("Failed to create invitation");
      return created;
    })
    .catch(async (err: unknown) => {
      if (!isUniqueViolation(err)) throw err;
      // Lost the race against a concurrent create for the same pair: report the
      // row that won, exactly as the pre-check would have. Without a winner
      // (the rival was cancelled between the INSERT and this read) the 409's
      // required `invitation_id` would be empty, so the constraint violation
      // itself is what surfaces.
      const [winner] = await db
        .select({ id: orgInvitations.id })
        .from(orgInvitations)
        .where(pendingForPair)
        .limit(1);
      if (!winner) throw err;
      throw new InvitationAlreadyPendingError(winner.id);
    });

  if (getAppConfig().features.smtp) {
    const [orgName, inviterName] = await Promise.all([
      getOrgName(orgId),
      getInviterName(invitedBy),
    ]);
    const inviteUrl = `${getEnv().APP_URL}/invite/${token}`;
    void sendEmail("invitation", {
      to: normalizedEmail,
      email: normalizedEmail,
      inviteUrl,
      orgName,
      inviterName: inviterName ?? "Un membre",
      role,
      locale: "fr",
    });
  }

  return invitation;
}

export type Invitation = typeof orgInvitations.$inferSelect;

export function assertInvitationExists(
  invitation: Invitation | null,
): asserts invitation is Invitation {
  if (!invitation) {
    throw new ApiError({
      status: 404,
      code: "invitation_not_found",
      title: "Not Found",
      detail: "Invitation not found",
    });
  }
}

/** Every door that reads an invitation by its token refuses one that is no longer pending, by why. */
export function assertInvitationUsable(invitation: Pick<Invitation, "status" | "expiresAt">): void {
  if (invitation.status === "accepted") {
    throw gone("invitation_accepted", "Invitation already accepted");
  }
  if (invitation.status === "cancelled") {
    throw gone("invitation_cancelled", "Invitation cancelled");
  }
  if (invitation.status === "declined") {
    throw gone("invitation_declined", "Invitation declined");
  }
  if (invitation.status === "expired" || invitation.expiresAt < new Date()) {
    throw gone("invitation_expired", "Invitation expired");
  }
}

export async function getInvitationByToken(token: string) {
  const [row] = await db
    .select()
    .from(orgInvitations)
    .where(eq(orgInvitations.token, token))
    .limit(1);

  return row ?? null;
}

/** One pending invitation of `orgId`, or null. */
export async function getPendingInvitation(invitationId: string, orgId: string) {
  const [row] = await db
    .select()
    .from(orgInvitations)
    .where(
      scopedWhere(orgInvitations, {
        orgId,
        extra: [eq(orgInvitations.id, invitationId), eq(orgInvitations.status, "pending")],
      }),
    )
    .limit(1);
  return row ?? null;
}

/**
 * The invitations an inviter follows, newest first: every pending one, and every declined one
 * until the date it would have expired or until a later invitation to the same address, which
 * answers it (`createInvitation` refuses only a pending pair, so a declined address is invited
 * again like a new one).
 */
export async function getOrgInvitations(orgId: string) {
  const later = alias(orgInvitations, "later");
  return db
    .select()
    .from(orgInvitations)
    .where(
      scopedWhere(orgInvitations, {
        orgId,
        extra: [
          or(
            eq(orgInvitations.status, "pending"),
            and(
              eq(orgInvitations.status, "declined"),
              gt(orgInvitations.expiresAt, new Date()),
              notExists(
                db
                  .select({ id: later.id })
                  .from(later)
                  .where(
                    and(
                      eq(later.orgId, orgInvitations.orgId),
                      eq(later.email, orgInvitations.email),
                      gt(later.createdAt, orgInvitations.createdAt),
                    ),
                  ),
              ),
            ),
          ),
        ],
      }),
    )
    .orderBy(desc(orgInvitations.createdAt));
}

/**
 * The pending, unexpired invitations addressed to `userId`'s email, newest
 * first — and none unless that address is VERIFIED. An invitation link proves
 * its bearer reads the invited mailbox; here there is no link, so verification
 * is the only such proof. It crosses organizations by design: the caller is a
 * member of none of them yet. `id` is the handle `POST /api/me/invitations/:id/accept` and
 * `/decline` take; the secret token lives only in the e-mailed link.
 */
export async function listPendingInvitationsForUser(userId: string) {
  const inviter = alias(user, "inviter");
  const rows = await db
    .select({
      id: orgInvitations.id,
      role: orgInvitations.role,
      expiresAt: orgInvitations.expiresAt,
      org: {
        id: organizations.id,
        name: organizations.name,
        icon: organizations.icon,
        color: organizations.color,
      },
      displayName: profiles.displayName,
      name: inviter.name,
    })
    .from(orgInvitations)
    .innerJoin(
      user,
      and(
        eq(user.id, userId),
        eq(user.emailVerified, true),
        // `createInvitation` stores the address lower-cased and trimmed.
        eq(sql`lower(${user.email})`, orgInvitations.email),
      ),
    )
    .innerJoin(organizations, eq(organizations.id, orgInvitations.orgId))
    .leftJoin(inviter, eq(inviter.id, orgInvitations.invitedBy))
    .leftJoin(profiles, eq(profiles.id, inviter.id))
    .where(and(eq(orgInvitations.status, "pending"), gt(orgInvitations.expiresAt, new Date())))
    .orderBy(desc(orgInvitations.createdAt));
  return rows.map(({ displayName, name, ...invitation }) => ({
    ...invitation,
    inviterName: inviterNameOf({ displayName, name }),
  }));
}

/**
 * Atomically claim a single-use invitation: flips `pending → accepted` only if
 * it is still pending AND not yet expired, in one conditional UPDATE. Returns
 * the claimed row if THIS call won, null if the row was already consumed
 * (lost a concurrent race) or has passed `expiresAt`. The `WHERE status =
 * 'pending'` guard is what makes two simultaneous accepts safe — the row lock
 * lets exactly one UPDATE match. The `expiresAt > now()` guard closes the gap
 * between real expiry and the periodic `expireOldInvitations()` sweep that
 * flips the status to `expired`: without it an expired-but-not-yet-swept
 * invitation was still acceptable.
 *
 * `status` is the whole write. The row used to also record `accepted_by` /
 * `accepted_at`, which nothing ever read back — see the `orgInvitations` table
 * doc; both columns were dropped in `0055`. Who accepted and when is in the
 * audit log, which outlives the invitation row: the `org.invitation_accepted`
 * event written by `routes/invitations.ts` right after this call wins its
 * claim, whose `actor_id` is the who and whose `created_at` is the when.
 * That write did not exist when the columns were dropped, so the substitute
 * was a claim and not a fact for one release; `test/integration/routes/
 * invitations.test.ts` now asserts it.
 */
export async function markInvitationAccepted(invitationId: string, tx: DbOrTx = db) {
  const [claimed] = await tx
    .update(orgInvitations)
    .set({ status: "accepted" })
    .where(
      and(
        eq(orgInvitations.id, invitationId),
        eq(orgInvitations.status, "pending"),
        gt(orgInvitations.expiresAt, new Date()),
      ),
    )
    .returning();
  return claimed ?? null;
}

async function getInvitationById(invitationId: string) {
  if (!isUuid(invitationId)) return null;
  const [row] = await db
    .select()
    .from(orgInvitations)
    .where(eq(orgInvitations.id, invitationId))
    .limit(1);
  return row ?? null;
}

/**
 * The usable invitation `invitationId` when the caller's account holds its address, verified: the
 * listing's rule (`listPendingInvitationsForUser`), since no link proves the mailbox here. An
 * unknown id is a 404, an invitation no longer pending a 410, another address a 403.
 */
export async function getInvitationForInvitee(
  invitationId: string,
  userId: string,
): Promise<Invitation> {
  const invitation = await getInvitationById(invitationId);
  assertInvitationExists(invitation);
  assertInvitationUsable(invitation);

  const [account] = await db
    .select({ email: user.email, emailVerified: user.emailVerified })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);
  if (!account?.emailVerified) {
    throw new ApiError({
      status: 403,
      code: "email_not_verified",
      title: "Email not verified",
      detail: "Verify this account's email address to answer the invitations sent to it",
    });
  }
  if (account.email.toLowerCase() !== invitation.email.toLowerCase()) {
    throw new ApiError({
      status: 403,
      code: "email_mismatch",
      title: "Email mismatch",
      detail: `This invitation is for ${invitation.email}`,
    });
  }
  return invitation;
}

/**
 * The invitee turns a pending invitation down: `pending → declined`, a terminal state its inviter
 * sees in the organization's invitations. The rule is the listing's (`listPendingInvitationsForUser`):
 * the caller's account holds the invited address, verified, since no link proves the mailbox here.
 * An invitation no longer pending is refused by why, as accepting it is. The flip is one conditional
 * UPDATE, so a decline racing an accept, a cancel or another decline lets exactly one through; the
 * loser is answered from the row as it now stands.
 */
export async function declineInvitation(invitationId: string, userId: string): Promise<Invitation> {
  const invitation = await getInvitationForInvitee(invitationId, userId);

  const [declined] = await db
    .update(orgInvitations)
    .set({ status: "declined" })
    .where(
      and(
        eq(orgInvitations.id, invitation.id),
        eq(orgInvitations.status, "pending"),
        gt(orgInvitations.expiresAt, new Date()),
      ),
    )
    .returning();
  if (declined) return declined;

  const current = await getInvitationById(invitationId);
  assertInvitationExists(current);
  assertInvitationUsable(current);
  throw new Error("Invitation still pending after its decline matched no row");
}

export async function cancelInvitation(invitationId: string, orgId: string) {
  const [cancelled] = await db
    .update(orgInvitations)
    .set({ status: "cancelled" })
    .where(scopedWhere(orgInvitations, { orgId, extra: [eq(orgInvitations.id, invitationId)] }))
    .returning({ id: orgInvitations.id });
  return cancelled ?? null;
}

export async function updateInvitation(
  invitationId: string,
  orgId: string,
  values: { role: AssignableOrgRole; spaceAssignments: ReadonlyArray<SpaceAssignment> },
) {
  const [updated] = await db
    .update(orgInvitations)
    .set(values)
    .where(
      scopedWhere(orgInvitations, {
        orgId,
        extra: [eq(orgInvitations.id, invitationId), eq(orgInvitations.status, "pending")],
      }),
    )
    .returning();

  return updated ?? null;
}

export async function getOrgName(orgId: string): Promise<string> {
  const [row] = await db
    .select({ name: organizations.name })
    .from(organizations)
    .where(eq(organizations.id, orgId))
    .limit(1);
  return row?.name ?? "Organisation";
}

/** The name an inviter is shown under: their display name, else their account's. */
function inviterNameOf(row?: { displayName: string | null; name: string | null }): string | null {
  return row?.displayName || row?.name || null;
}

/** Null once the inviter's account is gone (`invited_by` is SET NULL): each caller words that. */
export async function getInviterName(userId: string): Promise<string | null> {
  const [row] = await db
    .select({ displayName: profiles.displayName, name: user.name })
    .from(user)
    .leftJoin(profiles, eq(profiles.id, user.id))
    .where(eq(user.id, userId))
    .limit(1);
  return inviterNameOf(row);
}

export async function expireOldInvitations() {
  const result = await db
    .update(orgInvitations)
    .set({ status: "expired" })
    .where(and(eq(orgInvitations.status, "pending"), lt(orgInvitations.expiresAt, new Date())))
    .returning({ id: orgInvitations.id });

  return result.length;
}
