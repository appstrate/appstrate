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
 * by the verified account e-mail. `origin` (the caller's address and user agent) goes to the audit
 * row. Returns the joined org, as `GET /api/orgs` lists it.
 */
export async function joinOrganizationWithInvitation(
  invitation: Invitation,
  userId: string,
  origin: { ip: string | null; userAgent: string | null },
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

  // Claim (conditional on `status = 'pending'`) and membership share one transaction: a concurrent
  // accept loses the claim; `provisionMember` is idempotent, so an existing member keeps it valid.
  const claimed = await db.transaction(async (tx) => {
    const current = await markInvitationAccepted(invitation.id, tx);
    if (!current) return null;
    // The claim locks and returns the current grant, including edits committed
    // since the initial lookup. Never apply that earlier snapshot.
    const invitedRole = current.role as AssignableOrgRole;
    const { created } = await provisionMember(tx, current.orgId, userId, invitedRole);
    // An existing member keeps their role: the answer names that one.
    const member = created ? null : await getOrgMember(current.orgId, userId, tx);
    if (!created && !member) throw new Error("Membership vanished while accepting an invitation");
    const role = member?.role ?? invitedRole;
    const assignments = await applySpaceAssignments(tx, {
      orgId: current.orgId,
      userId,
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

  // `recordAudit`, not the context wrapper: the invitee is no member yet, so the context has no org.
  // Written after the claim is won, so a race loser never logs an acceptance.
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
    ip: origin.ip,
    userAgent: origin.userAgent,
  });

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
