// SPDX-License-Identifier: Apache-2.0

/**
 * The launch prompts over the real routes: the version each caller's prompt launches is the one
 * the agent route gives them, and an agent without a published version is its writers' alone.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { AGENT_PROMPT_META_KEY } from "@appstrate/mcp-transport";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll } from "../../helpers/db.ts";
import {
  addOrgMember,
  createTestContext,
  createTestUser,
  type TestContext,
} from "../../helpers/auth.ts";
import { mcpModernRpc } from "../../helpers/mcp.ts";
import { everyPermission, messageHeaders } from "../../helpers/message-headers.ts";
import { registerTestPlatformApp } from "../../helpers/platform-app.ts";
import { seedServedAgent } from "../../helpers/responses-api.ts";
import {
  seedPackage,
  seedPackageVersion,
  seedPublishedVersion,
  seedSpace,
  seedSpaceMember,
  seedSpacePackage,
} from "../../helpers/seed.ts";

const app = getTestApp();
await registerTestPlatformApp();
const rpc = mcpModernRpc(app);

let owner: TestContext;
let team: { id: string };

/** An agent homed in the owner's default space, active there and in `team`. */
async function seedAgent(name: string): Promise<string> {
  const id = `@prompts/${name}`;
  await seedPackage({ id, orgId: owner.orgId, homeSpaceId: owner.defaultSpaceId });
  for (const spaceId of [owner.defaultSpaceId, team.id]) await seedSpacePackage(spaceId, id);
  return id;
}

/** `[agent, space, version launched]` of every prompt the caller is given. */
async function launches(headers: Record<string, string>): Promise<string[][]> {
  const { envelope } = await rpc(headers, "prompts/list");
  const prompts = envelope.result!.prompts as {
    name: string;
    _meta: Record<string, { packageId: string; spaceId: string }>;
  }[];
  return Promise.all(
    prompts.map(async ({ name, _meta }) => {
      const got = await rpc(headers, "prompts/get", { name });
      const [message] = got.envelope.result!.messages as { content: { text: string } }[];
      const version = /"version":"([^"]+)"/.exec(message!.content.text)![1]!;
      const { packageId, spaceId } = _meta[AGENT_PROMPT_META_KEY]!;
      return [packageId, spaceId === team.id ? "team" : "home", version];
    }),
  );
}

beforeEach(async () => {
  await truncateAll();
  owner = await createTestContext({ orgSlug: "prompts" });
  team = await seedSpace({ orgId: owner.orgId, name: "Team" });
  await seedPublishedVersion(await seedAgent("writer"), "1.0.0");
  await seedPackageVersion({ packageId: await seedAgent("beta"), version: "0.1.0-beta.1" });
});

describe("agent prompts over the agent routes", () => {
  it("launches a writer's drafts in their home, the published version elsewhere, from the chat", async () => {
    const chat = messageHeaders(owner, owner.orgId, {
      permissions: everyPermission(),
      spaceIds: [owner.defaultSpaceId, team.id],
      restricted: false,
    });
    expect(await launches(chat)).toEqual([
      ["@prompts/beta", "home", "draft"],
      ["@prompts/writer", "home", "draft"],
      ["@prompts/writer", "team", "1.0.0"],
    ]);
  });

  it("has what follows the command sent as the message of an agent that takes one", async () => {
    await seedServedAgent(owner, "talker", { message: { attachments: true } });
    const headers = { Cookie: owner.cookie, "X-Org-Id": owner.orgId };
    const promptOf = async (name: string) => {
      const args = { name, arguments: { request: "Where is my order?" } };
      const { envelope } = await rpc(headers, "prompts/get", args);
      const [message] = envelope.result!.messages as { content: { text: string } }[];
      return message!.content.text;
    };
    const talker = await promptOf("run-talker");
    expect(talker).toContain('"message":{}');
    expect(talker).toContain("- `message.files`: the URI of each file");
    expect(talker).toContain("Where is my order?");
    expect(await promptOf("run-writer")).not.toMatch(/"message"\s*:/);
  });

  it("launches the published version for who may only run the agent, and no beta", async () => {
    const runner = await createTestUser();
    await addOrgMember(owner.orgId, runner.id, "member");
    await seedSpaceMember({
      spaceId: owner.defaultSpaceId,
      userId: runner.id,
      presetRole: "runner",
    });
    const headers = { Cookie: runner.cookie, "X-Org-Id": owner.orgId };
    expect(await launches(headers)).toEqual([
      ["@prompts/writer", "home", "1.0.0"],
      ["@prompts/writer", "team", "1.0.0"],
    ]);
  });
});
