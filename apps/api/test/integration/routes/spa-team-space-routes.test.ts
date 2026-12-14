// SPDX-License-Identifier: Apache-2.0

/**
 * The SPA's `teamSpaceOnly` route flags (`apps/web/src/lib/route-access.ts`)
 * pinned to the server: a flagged page disappears in a personal space, so the
 * write it exists for (a create, or the space's own update) must be one the server refuses there by rule (409
 * `personal_space_*`, RBAC spec §3.6) — and a page left unflagged must be one
 * whose write still works. Flagging a route with no refusal behind it hides a
 * usable page; this suite fails until the route has an entry here, or, for a
 * module feature's page, in the module suite `MODULE_SUITES` names.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll } from "../../helpers/db.ts";
import { expectProblem } from "../../helpers/assertions.ts";
import {
  addOrgMember,
  authHeaders,
  createTestContext,
  createTestUser,
  type TestContext,
} from "../../helpers/auth.ts";
import { ROUTE_ACCESS } from "../../../../web/src/lib/route-access.ts";

const app = getTestApp();

type Declaration = { feature?: string; teamSpaceOnly?: true };
const flagged = Object.entries(ROUTE_ACCESS as Record<string, Declaration>)
  .filter(([, access]) => access.teamSpaceOnly)
  .map(([path, access]) => ({ path, feature: access.feature }));

/** Repo-relative suite pinning a module feature's flagged pages, with the module loaded. */
const MODULE_SUITES: Record<string, string> = {
  oidc: "apps/api/src/modules/oidc/test/integration/routes/spa-team-space-routes.test.ts",
};
const coreFlagged = flagged.filter((route) => route.feature === undefined).map((r) => r.path);

const json = (ctx: TestContext, spaceId: string) => ({
  ...authHeaders(ctx, { "X-Space-Id": spaceId }),
  "Content-Type": "application/json",
});

/** The write each flagged page is for, sent in the caller's own personal space. */
const CREATE_IN_PERSONAL_SPACE: Record<
  string,
  (ctx: TestContext, personalId: string) => Response | Promise<Response>
> = {
  // Its name is the reader's own words and everything else its owner's: no field to write.
  "/o/:org/s/:space/settings/general": (ctx, personalId) =>
    app.request(`/api/spaces/${personalId}`, {
      method: "PATCH",
      headers: json(ctx, personalId),
      body: JSON.stringify({ name: "Brouillons" }),
    }),
  "/o/:org/s/:space/settings/members": async (ctx, personalId) => {
    const colleague = await createTestUser();
    await addOrgMember(ctx.orgId, colleague.id, "member");
    return app.request(`/api/spaces/${personalId}/members`, {
      method: "POST",
      headers: json(ctx, personalId),
      body: JSON.stringify({ userId: colleague.id, preset_role: "viewer" }),
    });
  },
  "/o/:org/s/:space/settings/api-keys": (ctx, personalId) =>
    app.request("/api/api-keys", {
      method: "POST",
      headers: json(ctx, personalId),
      body: JSON.stringify({ name: "headless", scopes: ["agents:read"] }),
    }),
  "/o/:org/s/:space/settings/end-users": (ctx, personalId) =>
    app.request("/api/end-users", {
      method: "POST",
      headers: json(ctx, personalId),
      body: JSON.stringify({ externalId: "ext-1" }),
    }),
};

describe("SPA teamSpaceOnly routes ↔ personal-space refusals", () => {
  let ctx: TestContext;
  let personalId: string;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "teamonly" });
    // The listing provisions the caller's personal space.
    const res = await app.request("/api/spaces", { headers: authHeaders(ctx) });
    const { data } = (await res.json()) as { data: { id: string; personal: boolean }[] };
    personalId = data.find((space) => space.personal)!.id;
  });

  it("pins every flagged core route to a write, and no other", () => {
    expect(coreFlagged.length).toBeGreaterThan(0);
    expect(Object.keys(CREATE_IN_PERSONAL_SPACE).sort()).toEqual([...coreFlagged].sort());
  });

  it("leaves every flagged module route to a module suite that exists", async () => {
    for (const { feature } of flagged) {
      if (feature === undefined) continue;
      expect(Object.keys(MODULE_SUITES)).toContain(feature);
      const suite = new URL(`../../../../../${MODULE_SUITES[feature]}`, import.meta.url);
      expect(await Bun.file(suite).exists()).toBe(true);
    }
  });

  for (const path of coreFlagged) {
    it(`${path}: its write is refused in a personal space`, async () => {
      const res = await CREATE_IN_PERSONAL_SPACE[path]!(ctx, personalId);
      const problem = await expectProblem(res, 409);
      expect(problem.code).toMatch(/^personal_space_/);
    });
  }

  it("CONTROL: an unflagged space page keeps its write in a personal space", async () => {
    // `/o/:org/s/:space/agents` stays: a personal space is where its owner drafts agents.
    expect("teamSpaceOnly" in ROUTE_ACCESS["/o/:org/s/:space/agents"]).toBe(false);
    const res = await app.request("/api/packages/agents", {
      method: "POST",
      headers: json(ctx, personalId),
      body: JSON.stringify({
        manifest: {
          name: "@teamonly/draft",
          version: "1.0.0",
          type: "agent",
          schema_version: "0.1",
          display_name: "Draft",
          description: "Drafted in a personal space",
        },
        content: "You draft.",
      }),
    });
    expect(res.status, await res.clone().text()).toBe(201);
  });
});
