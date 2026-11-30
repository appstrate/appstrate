// SPDX-License-Identifier: Apache-2.0

/**
 * The conversation's skill-discovery switch, platform half. The handler mints
 * the turn's MCP loopback bearer from `turnPermissions(...)`; here a real
 * `builder` presents a bearer minted both ways, and the platform's own guards
 * must refuse the skill surfaces only on the narrowed one. Every refusal has
 * its control on the unnarrowed bearer, so none can pass by the request
 * failing for another reason.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext, memberContext } from "../../helpers/auth.ts";
import { registerTestPlatformApp } from "../../helpers/platform-app.ts";
// By path, as `view-as.test.ts` does: the minting secret is process-local to
// that file, and this is the module instance the chat module registered its
// auth strategy from.
import { mintMcpLoopbackToken } from "../../../../../packages/module-chat/src/loopback-auth.ts";
import { turnPermissions } from "../../../../../packages/module-chat/src/turn-permissions.ts";

const app = getTestApp();
await registerTestPlatformApp();

interface ListedSpace {
  id: string;
  permissions: string[];
}

let bearer: (skillDiscovery: boolean) => Record<string, string>;

beforeEach(async () => {
  await truncateAll();
  const owner = await createTestContext({ orgSlug: "chat-discovery-ceiling" });
  const builder = await memberContext(owner, "member", "builder");

  // The set `c.get("permissions")` holds on the builder's own `/api/orgs/:orgId/chat`
  // request — read from the platform, not written down here.
  const listed = await app.request("/api/spaces", {
    headers: { Cookie: builder.cookie, "X-Org-Id": builder.orgId },
  });
  expect(listed.status).toBe(200);
  const { data } = (await listed.json()) as { data: ListedSpace[] };
  const resolved = data.find((space) => space.id === builder.defaultSpaceId)!.permissions;
  // The premise: the role grants them, so a 403 below can only come from the token.
  for (const permission of ["mcp:read", "skills:read", "skills:write"]) {
    expect(resolved).toContain(permission);
  }

  bearer = (skillDiscovery) => {
    const token = mintMcpLoopbackToken({
      userId: builder.user.id,
      email: builder.user.email,
      name: builder.user.name,
      orgId: builder.orgId,
      orgRole: "member",
      permissions: turnPermissions(resolved, { skillDiscovery }),
    });
    return {
      Authorization: `Bearer ${token}`,
      "X-Org-Id": builder.orgId,
      "X-Space-Id": builder.defaultSpaceId,
    };
  };
});

describe("a chat turn with skill discovery off", () => {
  it("is refused the skill listing although the builder's role grants it", async () => {
    const list = (skillDiscovery: boolean) =>
      app.request("/api/packages/skills", { headers: bearer(skillDiscovery) });
    expect((await list(false)).status).toBe(403);
    // Control: the same bearer with discovery on lists them.
    expect((await list(true)).status).toBe(200);
  });

  it("is refused writing a skill, whose response would echo its SKILL.md", async () => {
    const create = (skillDiscovery: boolean) =>
      app.request("/api/packages/skills", {
        method: "POST",
        headers: { ...bearer(skillDiscovery), "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
    expect((await create(false)).status).toBe(403);
    // Control: with discovery on the guard passes and the empty body is judged.
    expect((await create(true)).status).toBe(400);
  });
});
