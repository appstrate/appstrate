// SPDX-License-Identifier: Apache-2.0

/**
 * A gate reads the kind a credential DECLARES, never its transport.
 *
 * Issue #1456: the kind was inferred from `authMethod`/`deferOrgResolution`, so
 * a chat message's bearer — the same person, another carrier —
 * was neither, and a chat turn in a personal space 404'd.
 */

import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { setPrincipalPermissionsProviders } from "@appstrate/core/principal-permissions";
import type { AppstrateModule } from "@appstrate/core/module";
import { getTestApp } from "../../helpers/app.ts";
import { getDiscoveredModules } from "../../helpers/test-modules.ts";
import { truncateAll } from "../../helpers/db.ts";
import { expectProblem } from "../../helpers/assertions.ts";
import {
  addOrgMember,
  authHeaders,
  createTestContext,
  memberContext,
  orgOnlyHeaders,
  type TestContext,
} from "../../helpers/auth.ts";
import { seedApiKey, seedPackage, seedSpace, seedSpaceMember } from "../../helpers/seed.ts";
import { ensurePersonalSpaceFor } from "../../helpers/personal-space.ts";
// The minting secret is process-local to that file: importing it by path gets
// the instance whose strategy the running app verifies against.
import { messageHeaders } from "../../helpers/message-headers.ts";

/** Org-level, and absent from a `member`'s role set — see `lib/permissions.ts`. */
const GRANT = "model-provider-credentials:read";

/** `orgId:userId` → what the stub resolver answers. Rewritten per test. */
const answers = new Map<string, string[]>();

const grantModule: AppstrateModule = {
  manifest: { id: "stub-kind-grants", name: "Stub Kind Grants", version: "1.0.0" },
  async init() {},
  principalPermissions: {
    mayGrant: [GRANT],
    async resolve({ orgId, userId }) {
      return answers.get(`${orgId}:${userId}`) ?? [];
    },
  },
};

const app = getTestApp({ modules: [...getDiscoveredModules(), grantModule] });

// The registration above is global; hand it back so no other file inherits it.
afterAll(() => setPrincipalPermissionsProviders(null));

/** The ceiling of a chat message, as narrow as the reads below need. */
const CHAT_SCOPE = ["spaces:read", "agents:read", "skills:read"];

const chatHeaders = (ctx: TestContext, permissions: string[] = CHAT_SCOPE) =>
  messageHeaders(ctx, ctx.orgId, { permissions });

const agentsViaChat = (ctx: TestContext, spaceId: string) =>
  app.request("/api/agents", { headers: { ...chatHeaders(ctx), "X-Space-Id": spaceId } });

async function listSpaceIds(headers: Record<string, string>): Promise<string[]> {
  const res = await app.request("/api/spaces", { headers });
  expect(res.status, await res.clone().text()).toBe(200);
  return ((await res.json()) as { data: Array<{ id: string }> }).data.map((s) => s.id);
}

const spacesVia = (ctx: TestContext) => listSpaceIds(chatHeaders(ctx));

describe("a chat message is the person, wherever a gate asks", () => {
  let owner: TestContext;
  let admin: TestContext;
  let member: TestContext;
  /** No row in the closed team space below. */
  let stranger: TestContext;
  let personalId: string;
  let teamId: string;

  beforeEach(async () => {
    await truncateAll();
    answers.clear();
    owner = await createTestContext({ orgSlug: "kind-org" });
    admin = await memberContext(owner, "admin");
    member = await memberContext(owner, "member");
    stranger = await memberContext(owner, "member");
    personalId = (await ensurePersonalSpaceFor(owner.orgId, member.user.id)).id;
    await ensurePersonalSpaceFor(owner.orgId, admin.user.id);
    const team = await seedSpace({ orgId: owner.orgId, name: "Team", visibility: "closed" });
    teamId = team.id;
    await seedSpaceMember({ spaceId: teamId, userId: member.user.id, presetRole: "operator" });
  });

  it("serves the member's own chat turn inside it, and refuses an admin's", async () => {
    // Before #1456 this 404'd: `callerPersonalOwnerId` answered `null` for it.
    const mine = await agentsViaChat(member, personalId);
    expect(mine.status, await mine.clone().text()).toBe(200);

    // §3.6: an org `admin` holds `admin` in every TEAM space, and still none here.
    await expectProblem(await agentsViaChat(admin, personalId), 404);
  });

  it("reaches a closed team space the member joined", async () => {
    const joined = await agentsViaChat(member, teamId);
    expect(joined.status, await joined.clone().text()).toBe(200);

    // No row, no reach.
    expect((await agentsViaChat(stranger, teamId)).status).toBe(404);
  });

  it("lists the member's own personal space from their chat", async () => {
    // The API-key half: `personal-spaces.test.ts`, "unreachable by an API key".
    expect(await spacesVia(member)).toContain(personalId);
    // The session control, then the negative: nobody else's shows up.
    expect(await listSpaceIds(orgOnlyHeaders(member))).toContain(personalId);
    expect(await spacesVia(admin)).not.toContain(personalId);
  });

  describe("per-principal grants travel with the person", () => {
    async function advertisedPermissions(headers: Record<string, string>): Promise<string[]> {
      const res = await app.request("/api/orgs", { headers });
      expect(res.status, await res.clone().text()).toBe(200);
      const body = (await res.json()) as { data: Array<{ permissions: string[] }> };
      return body.data[0]!.permissions;
    }

    it("reaches the message when its ceiling claims the string, and stops there", async () => {
      answers.set(`${owner.orgId}:${member.user.id}`, [GRANT]);

      expect(await advertisedPermissions(orgOnlyHeaders(member))).toContain(GRANT);
      // #1456's sibling: `principalGrants` answered EMPTY for it.
      const claimed = chatHeaders(member, [...CHAT_SCOPE, GRANT]);
      expect(await advertisedPermissions(claimed)).toContain(GRANT);

      // The ceiling still binds; `spaces:read` proves the list is not empty.
      const unclaimedHeaders = chatHeaders(member);
      const unclaimed = await advertisedPermissions(unclaimedHeaders);
      expect(unclaimed).not.toContain(GRANT);
      expect(unclaimed).toContain("spaces:read");

      // Advertising is not enforcing: above is `listCallerOrganizations`,
      // below is the `permissions` set the pipeline wrote, and both must agree.
      // `/registry` is org-only and reads the in-memory registry, so only the
      // permission moves its status.
      const guarded = (headers: Record<string, string>) =>
        app.request("/api/model-provider-credentials/registry", { headers });

      expect((await guarded(orgOnlyHeaders(member))).status).toBe(200);
      const enforced = await guarded(claimed);
      expect(enforced.status, await enforced.clone().text()).toBe(200);
      await expectProblem(await guarded(unclaimedHeaders), 403);
    });

    // A delegate never takes them: `middleware/principal-permissions.test.ts`.
  });
});

describe("a cross-organization fork reads the kind", () => {
  const AGENT = "@forksource/reachable";
  /** Clears `requireAnyPackageWrite` and the post-gate `agents:write` check. */
  const FORK_SCOPE = ["agents:read", "agents:write", "spaces:read"] as const;
  let home: TestContext;
  let source: TestContext;

  beforeEach(async () => {
    await truncateAll();
    home = await createTestContext({ orgSlug: "forkhome" });
    source = await createTestContext({ orgSlug: "forksource" });
    await addOrgMember(source.orgId, home.user.id, "member");
    await seedPackage({ id: AGENT, orgId: source.orgId, type: "agent" });
  });

  const fork = (headers: Record<string, string>) =>
    app.request("/api/packages/%40forksource/reachable/fork", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });

  it("lets a session invoke the person's foreign standing, and refuses a chat message and a key", async () => {
    // Past the gate the fork fails on the missing published version: a different refusal.
    await expectProblem(await fork(authHeaders(home)), 400, { code: "invalid_request" });
    // A message reaches the spaces of its conversation's organization, no other.
    const chat = { ...chatHeaders(home, [...FORK_SCOPE]), "X-Space-Id": home.defaultSpaceId };
    await expectProblem(await fork(chat), 404, { code: "not_found" });

    const key = await seedApiKey({
      orgId: home.orgId,
      spaceId: home.defaultSpaceId,
      createdBy: home.user.id,
      scopes: [...FORK_SCOPE],
    });
    // A delegate carries the creator's authority HERE, never their standing there.
    await expectProblem(await fork({ Authorization: `Bearer ${key.rawKey}` }), 404, {
      code: "not_found",
    });
  });
});
