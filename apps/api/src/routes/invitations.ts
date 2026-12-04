// SPDX-License-Identifier: Apache-2.0

import { Hono } from "hono";
import { db } from "@appstrate/db/client";
import { user } from "@appstrate/db/schema";
import { eq } from "drizzle-orm";
import { ApiError } from "../lib/errors.ts";
import {
  assertInvitationExists,
  assertInvitationUsable,
  getInvitationByToken,
  getInviterName,
  getOrgName,
} from "../services/invitations.ts";
import { joinOrganizationWithInvitation } from "../services/invitation-accept.ts";
import { getClientIpFromRequest } from "../lib/client-ip.ts";
import { getSessionForwardingCookies } from "../lib/auth-cookies.ts";

const router = new Hono();

// GET /invite/:token/info — public metadata for invitation
router.get("/:token/info", async (c) => {
  const token = c.req.param("token");
  const invitation = await getInvitationByToken(token);
  assertInvitationExists(invitation);
  assertInvitationUsable(invitation);

  const [orgName, inviterName, [existingUser]] = await Promise.all([
    getOrgName(invitation.orgId),
    invitation.invitedBy ? getInviterName(invitation.invitedBy) : null,
    db.select({ id: user.id }).from(user).where(eq(user.email, invitation.email)).limit(1),
  ]);

  return c.json({
    email: invitation.email,
    org_name: orgName,
    role: invitation.role,
    space_assignments: invitation.spaceAssignments,
    inviter_name: inviterName ?? "A member",
    expiresAt: invitation.expiresAt.toISOString(),
    is_new_user: !existingUser,
  });
});

// POST /invite/:token/accept — authenticated user joins the org.
//
// Public route (registered before the platform auth middleware) but a valid
// Better Auth session is REQUIRED: the caller authenticates first through the
// platform-standard path (OIDC when the module is loaded, otherwise the
// built-in email/password + social forms), then accepts. Account creation
// never happens here — this endpoint has a single responsibility: bind an
// already-authenticated user to the org named by the invitation token.
//
// Accept is a deliberate, session-bound POST: it is never a GET (no
// state-change on link prefetch) and never auto-fires, so an email-client
// prefetch or a logged-in stranger cannot silently join the org.
router.post("/:token/accept", async (c) => {
  const token = c.req.param("token");
  const invitation = await getInvitationByToken(token);
  assertInvitationExists(invitation);
  assertInvitationUsable(invitation);

  const session = await getSessionForwardingCookies(c).catch(() => null);

  if (!session?.user) {
    throw new ApiError({
      status: 401,
      code: "authentication_required",
      title: "Unauthorized",
      detail: "Authentication is required to accept an invitation",
    });
  }

  // The invitation is bound to a single email; the session must own it.
  // This is also the security backstop for the email pinned client-side on
  // the login/signup forms — a tampered email field cannot escape it.
  if (session.user.email.toLowerCase() !== invitation.email.toLowerCase()) {
    throw new ApiError({
      status: 403,
      code: "email_mismatch",
      title: "Email mismatch",
      detail: `This invitation is for ${invitation.email}`,
    });
  }

  return c.json(
    await joinOrganizationWithInvitation(invitation, session.user.id, {
      ip: getClientIpFromRequest(c.req.raw),
      userAgent: c.req.header("user-agent") ?? null,
    }),
  );
});

export default router;
