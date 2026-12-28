// SPDX-License-Identifier: Apache-2.0

/**
 * Auth-conditional header guard — `Appstrate-User`.
 *
 * `Appstrate-User` end-user impersonation is honored ONLY under API-key auth.
 * Under any other auth method it has no effect, so the central guard in
 * `auth-pipeline.ts` (AUTH_CONDITIONAL_HEADERS) rejects it with
 * `400 header_not_allowed` instead of silently ignoring it. Previously this
 * rule lived per-branch and had drifted: cookie auth 400'd, the OAuth/strategy
 * branch silently ignored the header.
 *
 * These tests pin both sides of the guard:
 *   - non-API-key auth (cookie/session) + header → 400 header_not_allowed
 *   - API-key auth is NOT preempted: bad-prefix header still reaches the
 *     API-key branch's own validation, and a valid end-user still impersonates
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext, authHeaders, type TestContext } from "../../helpers/auth.ts";
import { seedApiKey, seedEndUser } from "../../helpers/seed.ts";

const app = getTestApp();

describe("auth-conditional header guard (Appstrate-User)", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "guardorg" });
  });

  it("rejects Appstrate-User under cookie/session auth with 400 header_not_allowed", async () => {
    for (const value of ["eu_anything", ""]) {
      const res = await app.request("/api/runs", {
        headers: { ...authHeaders(ctx), "Appstrate-User": value },
      });

      expect(res.status).toBe(400);
      const body = (await res.json()) as { code?: string; param?: string };
      expect(body.code).toBe("header_not_allowed");
      expect(body.param).toBe("Appstrate-User");
    }
  });

  it("rejects Appstrate-User on every stream, for a key as for a session", async () => {
    const { rawKey } = await seedApiKey({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      scopes: ["runs:read-all"],
    });
    const { id: endUserId } = await seedEndUser({ spaceId: ctx.defaultSpaceId, orgId: ctx.orgId });
    for (const path of [
      `/api/realtime/runs?token=${rawKey}`,
      `/api/realtime/runs?orgId=${ctx.orgId}&spaceId=${ctx.defaultSpaceId}`,
      "/api/realtime/changes",
      `/api/orgs/${ctx.orgId}/realtime`,
    ]) {
      const res = await app.request(path, {
        headers: { Cookie: ctx.cookie, "Appstrate-User": endUserId },
      });
      expect(`${path}: ${res.status}`).toBe(`${path}: 400`);
      expect(await res.json()).toMatchObject({
        code: "header_not_allowed",
        param: "Appstrate-User",
      });
    }
  });

  it("does not preempt the API-key branch: a bad-prefix header is handled there, not by the guard", async () => {
    const apiKey = await seedApiKey({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      name: "guard-key-badprefix",
      scopes: ["runs:read"],
    });

    // An empty value names no one: it is refused, never read as an absent header.
    for (const value of ["not-an-eu-id", ""]) {
      const res = await app.request("/api/runs", {
        headers: {
          Authorization: `Bearer ${apiKey.rawKey}`,
          "X-Space-Id": ctx.defaultSpaceId,
          "Appstrate-User": value,
        },
      });

      // The API-key branch validates the eu_ prefix itself and rejects first —
      // the guard must NOT shadow it with header_not_allowed.
      expect(res.status).toBe(400);
      const body = (await res.json()) as { code?: string };
      expect(body.code).toBe("invalid_end_user_id");
    }
  });

  it("does NOT reject unrecognized headers (HTTP robustness, RFC 9110 §5.1)", async () => {
    // The guard rejects only KNOWN headers used under an auth method that cannot
    // honor them. Unknown headers must pass through untouched — blanket-rejecting
    // them would break proxies, tracing middleboxes, and forward-compat clients.
    // This pins the design decision so a future "reject unknown headers" change
    // can't land silently.
    const res = await app.request("/api/runs", {
      headers: { ...authHeaders(ctx), "X-Unrecognized-Header": "whatever" },
    });

    expect(res.status).toBe(200);
  });

  it("honors Appstrate-User impersonation under API-key auth (valid end-user → 200)", async () => {
    const endUser = await seedEndUser({
      spaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      externalId: "ext-guard-eu",
    });
    const apiKey = await seedApiKey({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      name: "guard-key-valid",
      scopes: ["runs:read"],
    });

    const res = await app.request("/api/runs", {
      headers: {
        Authorization: `Bearer ${apiKey.rawKey}`,
        "X-Space-Id": ctx.defaultSpaceId,
        "Appstrate-User": endUser.id,
      },
    });

    expect(res.status).toBe(200);
  });
});
