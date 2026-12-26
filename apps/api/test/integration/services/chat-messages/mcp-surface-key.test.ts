// SPDX-License-Identifier: Apache-2.0

/**
 * The invariant `mcp-surface-cache.ts` rests on, enforced against the REAL platform MCP server:
 * what a message's handshake learns (the server `instructions` and every tool descriptor) is a
 * function of `platformMcpSurfaceKey` alone. People who differ in everything else but reach the
 * same spaces with the same permissions get byte-identical answers, so one's cached surface is
 * exactly what the server would have told the next.
 *
 * If the server ever starts writing per-request content (an id, the injected skills) into a
 * descriptor or the instructions beyond what the key names, the equality below fails, and the key
 * has to grow before the cache may serve it. The controls prove the comparison can fail at all.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import type { ExtensionAPI } from "@appstrate/runner-pi";
import type { InjectedSkills } from "@appstrate/core/chat-contract";
import { db } from "@appstrate/db/client";
import { spaces } from "@appstrate/db/schema";
import { openConversationBearer } from "../../../../src/lib/run-bearer.ts";
import { authorNow } from "../../../../src/services/chat-messages/author.ts";
import { openTurnLargeResults } from "../../../../src/services/chat-messages/large-results.ts";
import { platformMcpSurfaceKey } from "../../../../src/services/chat-messages/mcp-surface-cache.ts";
import {
  connectPlatformMcp,
  platformMcpAccess,
} from "../../../../src/services/chat-messages/platform-connection.ts";
import { buildPlatformMcpTools } from "../../../../src/services/chat-messages/platform-tools.ts";
import { reachOf, turnSpacesOf } from "../../../../src/services/chat-messages/reach.ts";
import { buildRunTools } from "../../../../src/services/run-tools-mcp.ts";
import { createTestContext, memberContext, type TestContext } from "../../../helpers/auth.ts";
import { truncateAll } from "../../../helpers/db.ts";
import { ensurePersonalSpaceFor } from "../../../helpers/personal-space.ts";
import { registerTestPlatformApp } from "../../../helpers/platform-app.ts";
import { seedSpace } from "../../../helpers/seed.ts";
import { MESSAGE } from "../../../unit/services/chat-messages/turn-fixture.ts";

await registerTestPlatformApp();

interface Caller {
  ctx: TestContext;
  viewAs?: string;
  /** The one space the conversation is limited to. */
  spaceId?: string;
  /** What the message may do less than its person. */
  without?: string;
  injectedSkills?: InjectedSkills;
}

/** What a message of `caller` reaches, and the server as it reaches it. */
async function connectionOf({ ctx, viewAs, spaceId, without, injectedSkills }: Caller) {
  const author = (await authorNow(ctx.orgId, ctx.user.id, viewAs))!;
  const conversation = {
    spaceId: spaceId ?? null,
    restricted: Boolean(spaceId),
    selection: { skillDiscovery: true, pinnedSkills: [] },
  };
  const whole = reachOf(author, conversation);
  const permissions = whole.permissions.filter((permission) => permission !== without);
  const reach = { ...whole, permissions };
  const spaceIds = reach.spaces.map((space) => space.id);
  const ceiling = {
    permissions,
    spaceIds: spaceId ? spaceIds : null,
    chatSessionId: null,
    ...(viewAs ? { viewAs } : {}),
  };
  const { authorization } = openConversationBearer({
    run: {
      id: MESSAGE,
      ceiling,
      message: { chatSessionId: "chs_1", injectedSkills: injectedSkills ?? { skills: {} } },
    },
    ceiling,
    orgId: ctx.orgId,
    spaceId: spaceId ?? null,
    user: author.user,
    conversationSpaces: spaceIds,
  });
  return { reach, access: platformMcpAccess(ctx.orgId, authorization) };
}

/** One message's handshake against the real server, uncached: key and what it learned. */
async function handshake(caller: Caller) {
  const { reach, access } = await connectionOf(caller);
  const built = await buildPlatformMcpTools({
    ...access,
    largeResults: openTurnLargeResults({ orgId: "org_test", userId: "user_test" }),
    organization: turnSpacesOf(
      {
        orgId: caller.ctx.orgId,
        sessionId: "chs_1",
        userId: caller.ctx.user.id,
        originSpaceId: null,
      },
      reach,
    ),
    fileDelivery: { image: false, pdf: false },
    signal: new AbortController().signal,
    turnBudget: { deadlineAt: Date.now() + 60_000, stepCount: () => 0, runId: MESSAGE },
  });
  try {
    const tools: unknown[] = [];
    const pi = {
      registerTool: (tool: { name: string; description: string; parameters: unknown }) =>
        tools.push([tool.name, tool.description, tool.parameters]),
    } as unknown as ExtensionAPI;
    for (const factory of built.extensionFactories) factory(pi);
    return {
      key: platformMcpSurfaceKey(access.url, reach.permissions, reach.spaces),
      instructions: built.instructions ?? "",
      tools: JSON.stringify(tools),
    };
  } finally {
    await built.close();
  }
}

/** The kinds `search` declares in a handshake's tool list. */
function searchKinds(tools: string): string[] {
  const search = (JSON.parse(tools) as [string, string, unknown][]).find(
    ([name]) => name === "search",
  );
  const parameters = search?.[2] as {
    properties?: { kinds?: { items?: { enum?: string[] } } };
  };
  return parameters?.properties?.kinds?.items?.enum ?? [];
}

let owner: TestContext;

beforeEach(async () => {
  await truncateAll();
  owner = await createTestContext();
});

describe("platform MCP surface key purity", () => {
  it("answers callers with the same key byte-identically", async () => {
    const shown = { definition: "published", version: "1.0.0", spaceId: owner.defaultSpaceId };
    const [first, ...rest] = await Promise.all([
      handshake({ ctx: owner }),
      // The same reach, a skill shown by the prompt.
      handshake({ ctx: owner, injectedSkills: { skills: { "@purity/tone": shown } } } as Caller),
      // Another person of the organization holding the same reach.
      handshake({ ctx: await memberContext(owner, "owner") }),
    ]);
    // Not a vacuous comparison: the surface carries real content.
    expect(first!.instructions).toContain("## Operation index");
    expect(first!.tools).toContain("start_run");
    for (const other of rest) expect(other).toEqual(first!);
  });

  it("answers a role preview like the member it previews, under the same key", async () => {
    const builder = await memberContext(owner, "member", "builder");
    const spaceId = owner.defaultSpaceId;
    const real = await handshake({ ctx: builder, spaceId });
    const previewed = await handshake({
      ctx: owner,
      spaceId,
      viewAs: `org_role=member; space=${spaceId}; role=preset:builder`,
    });
    expect(previewed).toEqual(real);
  });

  it("answers a different permission list differently, under a different key", async () => {
    const whole = await handshake({ ctx: owner });
    const less = await handshake({ ctx: owner, without: "agents:write" });
    expect(less.key).not.toBe(whole.key);
    expect(less.instructions).not.toBe(whole.instructions);
  });

  it("names no space, so that one more, or another, changes no byte of what every message sends", async () => {
    const before = await handshake({ ctx: owner });
    const other = await seedSpace({ orgId: owner.orgId, name: "Other" });
    expect(await handshake({ ctx: owner })).toEqual(before);
    expect(await handshake({ ctx: owner, spaceId: other.id })).toEqual(
      await handshake({ ctx: owner, spaceId: owner.defaultSpaceId }),
    );
    expect(before.instructions + before.tools).not.toContain(owner.defaultSpaceId);
  });

  it("names none of the spaces that grant an act the others refuse either", async () => {
    const member = await memberContext(owner, "member", "viewer");
    const own = (await ensurePersonalSpaceFor(owner.orgId, member.user.id)).id;
    const { instructions, tools } = await handshake({ ctx: member });
    expect(instructions).toContain("createAgent");
    expect(instructions + tools).not.toContain(own);
    expect(instructions + tools).not.toContain(owner.defaultSpaceId);
    expect(instructions).toContain("the team spaces whose `can` holds");
  });

  it("offers the integration tools, and withholds them under a different key where the space closes the proxy", async () => {
    const closed = await seedSpace({ orgId: owner.orgId, name: "Closed" });
    await db.update(spaces).set({ credentialProxyOpen: false }).where(eq(spaces.id, closed.id));
    const opened = await handshake({ ctx: owner, spaceId: owner.defaultSpaceId });
    const shut = await handshake({ ctx: owner, spaceId: closed.id });
    expect(opened.tools).toContain("call_integration_tool");
    expect(shut.tools).not.toContain("call_integration_tool");
    expect(searchKinds(opened.tools)).toContain("integration_tool");
    expect(searchKinds(shut.tools)).not.toContain("integration_tool");
    expect(shut.key).not.toBe(opened.key);
  });
});

describe("the chat's own run tools", () => {
  it("are declared by neither the MCP server nor a run", async () => {
    const { access } = await connectionOf({ ctx: owner });
    const client = await connectPlatformMcp(access, new AbortController().signal);
    const { tools: served } = await client.listTools().finally(() => client.close());
    const run = { id: "run_1", orgId: "org_1", spaceId: "spc_1", packageId: "@acme/lead" };
    const ofRun = buildRunTools(
      { ...run, userId: "user_1", endUserId: null, ofAssistant: false },
      { hosted: true },
    );
    for (const tools of [served, ofRun.map(({ descriptor }) => descriptor)]) {
      const names = tools.map(({ name }) => name);
      expect(names).toContain("start_run");
      expect(names).not.toContain("continue_run");
      expect(JSON.stringify(tools)).not.toContain("answer_to");
    }
    // A message over that same server declares both.
    const { tools } = await handshake({ ctx: owner });
    expect(tools).toContain("continue_run");
    expect(tools).toContain("answer_to");
  });
});
