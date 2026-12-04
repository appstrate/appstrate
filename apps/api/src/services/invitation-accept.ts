// SPDX-License-Identifier: Apache-2.0

import { db } from "@appstrate/db/client";
import type { AssignableOrgRole } from "@appstrate/shared-types";
import { ApiError, gone } from "../lib/errors.ts";
import { auditSpaceAssignments } from "../lib/space-role-assignment.ts";
import { listedOrgPermissions } from "../lib/permissions.ts";
import { getOrgById, getOrgMember, provisionMember } from "./organizations.ts";
import { applySpaceAssignments } from "./space-assignments.ts";
import { recordAudit } from "./audit.ts";
import { markInvitationAccepted, type Invitation } from "./invitations.ts";

/**
 * Binds `userId` to the organization of a usable invitation, once the caller has proved they own
 * its address: the link's accept route by the session's e-mail, `POST /api/me/invitations/:id/accept`
 * by the verified account e-mail. Returns the joined org, as `GET /api/orgs` lists it.
 */
export async function joinOrganizationWithInvitation(
  invitation: Invitation,
  userId: string,
  request: { ip: string | null; userAgent: string | null },
) {
  const org = await getOrgById(invitation.orgId);
  if (!org) {
    throw new ApiError({
      status: 404,
      code: "org_not_found",
      title: "Not Found",
      detail: "Organization not found",
    });
  }

  // Claim the single-use token and add the membership in ONE transaction so
  // the two writes can never half-apply (user joined but invite still pending,
  // or vice versa). The claim is conditional on `status = 'pending'`, so two
  // concurrent accepts can't both succeed — the loser sees 0 rows claimed and
  // is reported as already-accepted. `provisionMember` is idempotent (it
  // swallows the unique violation and its personal-space upsert is a no-op on
  // an existing one), so an existing membership keeps the claim valid.
  const claimed = await db.transaction(async (tx) => {
    const current = await markInvitationAccepted(invitation.id, tx);
    if (!current) return null;
    // The claim locks and returns the current grant, including edits committed
    // since the initial token lookup. Never apply that earlier snapshot.
    const invitedRole = current.role as AssignableOrgRole;
    const { created } = await provisionMember(tx, current.orgId, userId, invitedRole);
    // An existing member keeps their role: the answer names that one.
    const member = created ? null : await getOrgMember(current.orgId, userId, tx);
    if (!created && !member) throw new Error("Membership vanished while accepting an invitation");
    const role = member?.role ?? invitedRole;
    const assignments = await applySpaceAssignments(tx, {
      orgId: current.orgId,
      userId: userId,
      addedBy: current.invitedBy,
      assignments: current.spaceAssignments,
      onMissing: "skip",
    });
    return { invitation: current, assignments, role, created };
  });

  if (!claimed) {
    // A concurrent accept consumed the token between our read and our claim.
    throw gone("invitation_accepted", "Invitation already accepted");
  }

  // Acceptance attribution. The `org_invitations` row records only THAT it was
  // accepted — its `accepted_by` / `accepted_at` columns were dropped in
  // migration 0055 because nothing read them, on the stated grounds that "who
  // accepted it and when is in the audit log". Nothing wrote that audit row,
  // so the claim was false and dropping the columns lost the attribution
  // outright; this is the write that makes it true. It joins the three
  // sibling invitation mutations (`org.invitation_created` / `_cancelled` /
  // `_role_updated` in `routes/organizations.ts`) under the same
  // `resourceType`. Recorded only AFTER the claim is won, so a loser of the
  // concurrent race never logs an acceptance it did not perform.
  //
  // `recordAudit`, not `recordAuditFromContext`: this route is mounted BEFORE
  // the platform auth + org-context middleware (the invitee is not yet a
  // member of the org they are joining), so the context carries neither
  // `orgId` nor `user` — the wrapper would attribute this to `system` and then
  // drop the row for want of an orgId. Both come from the values this handler
  // already verified. The insert is best-effort inside `recordAudit`: the
  // membership is committed either way.
  await recordAudit({
    orgId: invitation.orgId,
    actorType: "user",
    actorId: userId,
    action: "org.invitation_accepted",
    resourceType: "invitation",
    resourceId: invitation.id,
    after: {
      email: invitation.email,
      role: claimed.invitation.role,
      spaceAssignments: auditSpaceAssignments(claimed.assignments),
    },
    ip: request.ip,
    userAgent: request.userAgent,
  });

  // Bare joined-org resource — same shape as the items in GET /api/orgs.
  // The web accept page reads `id` to pin the org store.
  return {
    id: org.id,
    name: org.name,
    slug: org.slug,
    icon: org.icon,
    color: org.color,
    role: claimed.role,
    permissions: listedOrgPermissions(claimed.role),
    created: claimed.created,
    createdAt: org.createdAt,
    deleting_at: org.deletingAt,
  };
}
