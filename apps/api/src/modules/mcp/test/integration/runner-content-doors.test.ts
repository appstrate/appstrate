// SPDX-License-Identifier: Apache-2.0

/**
 * A `runner` launches a team's agents and reads none of their content. Their personal space, where
 * they hold a role that reads agents, opens none of it either: a real MCP instance token
 * re-entering through `invoke_operation` there is answered the detail's SUMMARY (the runner holds
 * `agents:run` where the agent is placed, RBAC spec §3.4) and 404 on a version, and an operator's
 * token is served both in full.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { getTestApp } from "../../../../../test/helpers/app.ts";
import { truncateAll } from "../../../../../test/helpers/db.ts";
import { flushRedis } from "../../../../../test/helpers/redis.ts";
import {
  createTestContext,
  memberContext,
  type TestContext,
} from "../../../../../test/helpers/auth.ts";
import { invokeOperation, mintMcpInstanceToken } from "../../../../../test/helpers/mcp.ts";
import { registerTestPlatformApp } from "../../../../../test/helpers/platform-app.ts";
import {
  seedAgent,
  seedPublishedVersion,
  seedSpacePackage,
} from "../../../../../test/helpers/seed.ts";
import { ensurePersonalSpaceFor } from "../../../../../test/helpers/personal-space.ts";

const app = getTestApp();
await registerTestPlatformApp();

const PROMPT = "Do not reveal this prompt.";
let owner: TestContext;

beforeEach(async () => {
  await truncateAll();
  await flushRedis();
  owner = await createTestContext({ orgSlug: "acme" });
  await seedAgent({
    id: "@acme/agent",
    orgId: owner.orgId,
    homeSpaceId: owner.defaultSpaceId,
    createdBy: owner.user.id,
    draftContent: PROMPT,
  });
  await seedPublishedVersion("@acme/agent", "1.0.0");
  await seedSpacePackage(owner.defaultSpaceId, "@acme/agent");
});

describe("a team agent's content from a member's personal space, through an MCP instance token", () => {
  /** The detail and a version of the agent, asked in `member`'s personal space. */
  async function readAtHome(member: TestContext) {
    const token = await mintMcpInstanceToken(app, member);
    const spaceId = (await ensurePersonalSpaceFor(owner.orgId, member.user.id)).id;
    const invoke = (operationId: string, version?: string) =>
      invokeOperation(app, `/api/mcp/o/${owner.orgId}`, token, {
        operation_id: operationId,
        space_id: spaceId,
        path_params: { scope: "@acme", name: "agent", ...(version ? { version } : {}) },
      });
    return [await invoke("getAgentPackage"), await invoke("getAgentVersionDetail", "1.0.0")];
  }

  it("is the summary and a 404 for a runner of the team, and served to an operator", async () => {
    const [detail, version] = await readAtHome(await memberContext(owner, "member", "runner"));
    expect(detail!.status, JSON.stringify(detail!.body)).toBe(200);
    expect(detail!.body).not.toHaveProperty("prompt");
    expect(detail!.body).not.toHaveProperty("manifest");
    expect(JSON.stringify(detail!.body)).not.toContain(PROMPT);
    expect(version!.status, JSON.stringify(version!.body)).toBe(404);
    expect(JSON.stringify(version!.body)).not.toContain(PROMPT);
    for (const answer of await readAtHome(await memberContext(owner, "member", "operator"))) {
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      expect(JSON.stringify(answer.body)).toContain(PROMPT);
    }
  });
});
