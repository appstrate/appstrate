// SPDX-License-Identifier: Apache-2.0

/**
 * `POST /api/me/invitations/{id}/decline` and `/accept`: the invitee answers an invitation listed for
 * their verified address. The invitation becomes `declined`, a terminal state its link and its
 * acceptance refuse, and its inviter sees it declined until the date it would have expired or
 * until the address is invited again. Every credential but the dashboard's session:
 * `modules/mcp/test/integration/pending-invitations-doors.test.ts`.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { and, eq } from "drizzle-orm";
import { auditEvents, orgInvitations } from "@appstrate/db/schema";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext, createTestUser, type TestContext } from "../../helpers/auth.ts";
import { seedApiKey, seedInvitation } from "../../helpers/seed.ts";
import { getDbRow } from "../../helpers/assertions.ts";

const app = getTestApp();

type Invitee = Awaited<ReturnType<typeof createTestUser>>;

function decline(invitationId: string, headers: Record<string, string>) {
  return app.request(`/api/me/invitations/${invitationId}/decline`, { method: "POST", headers });
}

async function codeOf(res: Response): Promise<string> {
  return ((await res.json()) as { code: string }).code;
}

async function statusOf(invitationId: string): Promise<string> {
  const row = await getDbRow(orgInvitations, eq(orgInvitations.id, invitationId));
  return row.status;
}

/** The inviter's view: the invitations of `GET /api/orgs/{orgId}`, as id → status. */
async function inviterView(ctx: TestContext): Promise<Record<string, string>> {
  const res = await app.request(`/api/orgs/${ctx.orgId}`, {
    headers: { Cookie: ctx.cookie, "X-Org-Id": ctx.orgId },
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { invitations: Array<{ id: string; status: string }> };
  return Object.fromEntries(body.invitations.map(({ id, status }) => [id, status]));
}

describe("POST /api/me/invitations/{id}/decline and /accept", () => {
  let ctx: TestContext;
  let invitee: Invitee;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "inviting-org" });
    invitee = await createTestUser({ emailVerified: true });
  });

  it("declines the invitation, without X-Org-Id, and records who did it", async () => {
    const inv = await seedInvitation({
      orgId: ctx.orgId,
      email: invitee.email,
      invitedBy: ctx.user.id,
      role: "admin",
    });

    const res = await decline(inv.id, { Cookie: invitee.cookie });

    expect(res.status).toBe(204);
    expect(await statusOf(inv.id)).toBe("declined");
    const audit = await getDbRow(
      auditEvents,
      and(eq(auditEvents.action, "org.invitation_declined"), eq(auditEvents.resourceId, inv.id))!,
    );
    expect(audit.orgId).toBe(ctx.orgId);
    expect(audit.resourceType).toBe("invitation");
    expect(audit.actorType).toBe("user");
    expect(audit.actorId).toBe(invitee.id);
    expect(audit.after).toEqual({ email: invitee.email, role: "admin" });
  });

  it("takes the invitation off the invitee's list, and its link no longer joins", async () => {
    const inv = await seedInvitation({ orgId: ctx.orgId, email: invitee.email });

    expect((await decline(inv.id, { Cookie: invitee.cookie })).status).toBe(204);

    const list = await app.request("/api/me/invitations", { headers: { Cookie: invitee.cookie } });
    expect(((await list.json()) as { data: unknown[] }).data).toEqual([]);
    const info = await app.request(`/invite/${inv.token}/info`);
    expect(info.status).toBe(410);
    expect(await codeOf(info)).toBe("invitation_declined");
    const accept = await app.request(`/invite/${inv.token}/accept`, {
      method: "POST",
      headers: { Cookie: invitee.cookie },
    });
    expect(accept.status).toBe(410);
    expect(await codeOf(accept)).toBe("invitation_declined");
  });

  it("shows the inviter the invitation declined, beside the pending ones", async () => {
    const declined = await seedInvitation({ orgId: ctx.orgId, email: invitee.email });
    const pending = await seedInvitation({ orgId: ctx.orgId, email: "other@test.com" });

    await decline(declined.id, { Cookie: invitee.cookie });

    expect(await inviterView(ctx)).toEqual({ [declined.id]: "declined", [pending.id]: "pending" });
  });

  it("lets the inviter invite the address again, the new invitation answering the declined one", async () => {
    const declined = await seedInvitation({ orgId: ctx.orgId, email: invitee.email });
    await decline(declined.id, { Cookie: invitee.cookie });

    const res = await app.request(`/api/orgs/${ctx.orgId}/members`, {
      method: "POST",
      headers: { Cookie: ctx.cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ email: invitee.email, role: "member" }),
    });

    expect(res.status).toBe(201);
    const created = (await res.json()) as { id: string; status: string };
    expect(created.status).toBe("pending");
    expect(await inviterView(ctx)).toEqual({ [created.id]: "pending" });
    expect(await statusOf(declined.id)).toBe("declined");
  });

  it("stops showing a declined invitation once it would have expired", async () => {
    const inv = await seedInvitation({
      orgId: ctx.orgId,
      email: invitee.email,
      expiresAt: new Date(Date.now() - 1000),
      status: "declined",
    });

    expect(await inviterView(ctx)).not.toHaveProperty(inv.id);
  });

  it("answers an invitation sent to another address as an unknown id, and leaves it pending", async () => {
    const inv = await seedInvitation({ orgId: ctx.orgId, email: "someone-else@test.com" });

    const res = await decline(inv.id, { Cookie: invitee.cookie });

    expect(res.status).toBe(404);
    const body = await res.text();
    expect(JSON.parse(body).code).toBe("invitation_not_found");
    expect(body).not.toContain("someone-else@test.com");
    expect(await statusOf(inv.id)).toBe("pending");
  });

  it("refuses an unverified address with email_not_verified, even the invited one", async () => {
    const unverified = await createTestUser({ emailVerified: false });
    const inv = await seedInvitation({ orgId: ctx.orgId, email: unverified.email });

    const res = await decline(inv.id, { Cookie: unverified.cookie });

    expect(res.status).toBe(403);
    expect(await codeOf(res)).toBe("email_not_verified");
    expect(await statusOf(inv.id)).toBe("pending");
  });

  it.each([
    ["accepted", "invitation_accepted"],
    ["cancelled", "invitation_cancelled"],
    ["declined", "invitation_declined"],
    ["expired", "invitation_expired"],
  ] as const)("refuses an invitation already %s with 410 %s", async (status, code) => {
    const inv = await seedInvitation({ orgId: ctx.orgId, email: invitee.email, status });

    const res = await decline(inv.id, { Cookie: invitee.cookie });

    expect(res.status).toBe(410);
    expect(await codeOf(res)).toBe(code);
    expect(await statusOf(inv.id)).toBe(status);
  });

  it("refuses a pending invitation past its expiry, not yet swept, with invitation_expired", async () => {
    const inv = await seedInvitation({
      orgId: ctx.orgId,
      email: invitee.email,
      expiresAt: new Date(Date.now() - 1000),
    });

    const res = await decline(inv.id, { Cookie: invitee.cookie });

    expect(res.status).toBe(410);
    expect(await codeOf(res)).toBe("invitation_expired");
    expect(await statusOf(inv.id)).toBe("pending");
  });

  it("answers an unknown id with invitation_not_found", async () => {
    const res = await decline("not-a-token", { Cookie: invitee.cookie });

    expect(res.status).toBe(404);
    expect(await codeOf(res)).toBe("invitation_not_found");
  });

  describe("accept by id", () => {
    const accept = (id: string, cookie: string) =>
      app.request(`/api/me/invitations/${id}/accept`, {
        method: "POST",
        headers: { Cookie: cookie },
      });

    it("refuses an unverified address with email_not_verified, the invitation staying pending", async () => {
      const unverified = await createTestUser({ emailVerified: false });
      const own = await seedInvitation({ orgId: ctx.orgId, email: unverified.email });

      const res = await accept(own.id, unverified.cookie);

      expect(res.status).toBe(403);
      expect(await codeOf(res)).toBe("email_not_verified");
      expect(await statusOf(own.id)).toBe("pending");
    });

    it("answers another address's invitation as an unknown id, naming no address", async () => {
      const foreign = await seedInvitation({ orgId: ctx.orgId, email: "someone-else@test.com" });

      const res = await accept(foreign.id, invitee.cookie);

      expect(res.status).toBe(404);
      const body = await res.text();
      expect(JSON.parse(body).code).toBe("invitation_not_found");
      expect(body).not.toContain("someone-else@test.com");
      expect(await statusOf(foreign.id)).toBe("pending");
    });

    it("answers an unknown id with invitation_not_found", async () => {
      const res = await accept(crypto.randomUUID(), invitee.cookie);

      expect(res.status).toBe(404);
      expect(await codeOf(res)).toBe("invitation_not_found");
    });

    it.each([
      ["accepted", "invitation_accepted"],
      ["expired", "invitation_expired"],
    ] as const)("refuses an invitation already %s with 410 %s", async (status, code) => {
      const inv = await seedInvitation({ orgId: ctx.orgId, email: invitee.email, status });

      const res = await accept(inv.id, invitee.cookie);

      expect(res.status).toBe(410);
      expect(await codeOf(res)).toBe(code);
    });

    it("joins the organization through an owned pending invitation", async () => {
      const inv = await seedInvitation({ orgId: ctx.orgId, email: invitee.email });

      const res = await accept(inv.id, invitee.cookie);

      expect(res.status).toBe(200);
      expect(await statusOf(inv.id)).toBe("accepted");
    });
  });

  it("lets exactly one of a decline and an accept racing on the same invitation through", async () => {
    const inv = await seedInvitation({ orgId: ctx.orgId, email: invitee.email });

    const [declined, accepted] = await Promise.all([
      decline(inv.id, { Cookie: invitee.cookie }),
      app.request(`/invite/${inv.token}/accept`, {
        method: "POST",
        headers: { Cookie: invitee.cookie },
      }),
    ]);

    const statuses = [declined.status, accepted.status].sort();
    expect([
      [200, 410],
      [204, 410],
    ]).toContainEqual(statuses);
    expect(await statusOf(inv.id)).toBe(declined.status === 204 ? "declined" : "accepted");
  });

  it("refuses an API key with dashboard_session_required", async () => {
    const elsewhere = await createTestContext({ orgSlug: "elsewhere-org" });
    const inv = await seedInvitation({ orgId: elsewhere.orgId, email: ctx.user.email });
    const apiKey = await seedApiKey({
      createdBy: ctx.user.id,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      scopes: [],
    });

    const res = await decline(inv.id, { Authorization: `Bearer ${apiKey.rawKey}` });

    expect(res.status).toBe(403);
    expect(await codeOf(res)).toBe("dashboard_session_required");
    expect(await statusOf(inv.id)).toBe("pending");
  });

  it("returns 401 without authentication", async () => {
    const inv = await seedInvitation({ orgId: ctx.orgId, email: invitee.email });

    const res = await decline(inv.id, {});

    expect(res.status).toBe(401);
    expect(await statusOf(inv.id)).toBe("pending");
  });
});
