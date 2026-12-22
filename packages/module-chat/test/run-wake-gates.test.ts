// SPDX-License-Identifier: Apache-2.0

/**
 * Who a woken turn acts for (`wake-auth.ts`), through the platform's own auth pipeline: the
 * conversation's user with the rights they hold now. A user who lost them is not answered, and the
 * notice is posted alone; one who previewed a role is, under that preview. The wake itself is
 * `run-wake.test.ts`.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { and, eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { organizationMembers, spaces } from "@appstrate/db/schema";
import { VIEW_AS_HEADER } from "@appstrate/core/permissions";
import { asRecordOrNull } from "@appstrate/core/safe-json";
import { getTestApp } from "../../../apps/api/test/helpers/app.ts";
import { registerTestPlatformApp } from "../../../apps/api/test/helpers/platform-app.ts";
import { truncateAll } from "../../../apps/api/test/helpers/db.ts";
import {
  authHeaders,
  createTestContext,
  memberContext,
  type TestContext,
} from "../../../apps/api/test/helpers/auth.ts";
import { seedRun, seedSpace } from "../../../apps/api/test/helpers/seed.ts";
import { getDiscoveredModules } from "../../../apps/api/test/helpers/test-modules.ts";
import { buildModuleInitContext } from "../../../apps/api/src/lib/modules/registry.ts";
import type { ChatEngine } from "../src/chat-stream.ts";
import { drainTurns } from "../src/inflight.ts";
import { ensureSession } from "../src/persistence.ts";
import { connectPlatformMcp } from "../src/pi-chat/mcp-tools.ts";
import { buildChatPlatformDeps, type ChatPlatformDeps } from "../src/platform-services.ts";
import { createChatRouter } from "../src/routes.ts";
import { wakeConversation } from "../src/run-wake.ts";
import { mintSessionId } from "../src/session-id.ts";
import { withWakeBearer } from "../src/wake-auth.ts";
import { modelsResponse, scriptedEngine } from "./chat-stream-harness.ts";
import { transcriptService } from "./transcript-service.ts";

await registerTestPlatformApp();
const app = getTestApp();

describe("who a woken turn acts for", () => {
  let owner: TestContext;
  let member: TestContext;
  let spaceId: string;
  let sessionId: string;

  beforeEach(async () => {
    await truncateAll();
    owner = await createTestContext({ orgSlug: "chat-wake" });
    member = await memberContext(owner, "member");
    ({ id: spaceId } = await seedSpace({ orgId: owner.orgId, name: "Team" }));
    sessionId = mintSessionId();
    await ensureSession(sessionId, owner.orgId, member.user.id, [spaceId], undefined, () => ({
      spaceId,
      restricted: false,
    }));
  });

  /** What the chat's route answers the wake, as the platform's pipeline judges it. */
  const refusal = (orgId = owner.orgId) =>
    withWakeBearer({ user: member.user, sessionId }, async (authorization) => {
      const res = await app.request(`/api/orgs/${orgId}/chat`, {
        method: "POST",
        headers: { Authorization: authorization },
      });
      return { status: res.status, detail: asRecordOrNull(await res.json())?.detail };
    });

  /** The conversation's entries once a run it launched ended and woke it. */
  async function told() {
    await seedRun({
      packageId: null,
      orgId: owner.orgId,
      spaceId,
      userId: member.user.id,
      status: "success",
      completedAt: new Date(),
      originChatSessionId: sessionId,
      chatEndOwed: true,
    });
    await wakeConversation(
      { dispatch: async (request) => app.fetch(request), transcript: transcriptService },
      { orgId: owner.orgId, sessionId },
    );
    return transcriptService.list(owner.orgId, sessionId, { limit: 100 });
  }

  const noticeAlone = [
    { kind: "step", type: "turn_end", data: { run_notice: { status: "success" } } },
  ];

  it("passes the pipeline as the conversation's user, up to the model it needs", async () => {
    // No model is configured here: the turn got as far as choosing one.
    expect(await refusal()).toMatchObject({
      status: 400,
      detail: expect.stringContaining("No enabled model is configured"),
    });
    expect(await told()).toMatchObject(noticeAlone);
  });

  it("is refused to a user removed from the organization", async () => {
    await db
      .delete(organizationMembers)
      .where(
        and(
          eq(organizationMembers.orgId, owner.orgId),
          eq(organizationMembers.userId, member.user.id),
        ),
      );
    expect((await refusal()).status).toBe(403);
    expect(await told()).toMatchObject(noticeAlone);
  });

  it("is refused to a user who no longer reaches the conversation's space", async () => {
    await db.update(spaces).set({ visibility: "closed" }).where(eq(spaces.id, spaceId));
    expect((await refusal()).status).toBe(404);
    expect(await told()).toMatchObject(noticeAlone);
  });

  it("opens no other organization's route", async () => {
    const other = await createTestContext({ orgSlug: "chat-wake-other" });
    expect((await refusal(other.orgId)).status).toBe(403);
  });
});

/** The whole platform, its chat on a scripted engine and one scripted model. */
function platformWith(engine: ChatEngine): ChatPlatformDeps {
  const deps: ChatPlatformDeps = {
    ...buildChatPlatformDeps(buildModuleInitContext()),
    transcript: transcriptService,
    resolveChatModel: async () => ({ subscription: false }),
    dispatch: async (request) =>
      new URL(request.url).pathname === "/api/models" ? modelsResponse() : platform.fetch(request),
  };
  const platform = getTestApp({
    modules: getDiscoveredModules().map((mod) =>
      mod.manifest.id === "chat"
        ? { ...mod, createRouter: () => createChatRouter(deps, engine) }
        : mod,
    ),
  });
  return deps;
}

describe("a woken turn under the role preview of the last send", () => {
  let owner: TestContext;
  let sessionId: string;
  let persona: string;
  /** What each turn's model got when it invited a member, which an operator may not. */
  let invited: string[];
  let deps: ChatPlatformDeps;

  beforeEach(async () => {
    await truncateAll();
    owner = await createTestContext({ orgSlug: "chat-wake-preview" });
    sessionId = mintSessionId();
    persona = `org_role=member; space=${owner.defaultSpaceId}; role=preset:operator`;
    invited = [];
    const { engine: answer } = scriptedEngine();
    deps = platformWith(async (input) => {
      const { url, headers, fetch } = input.platformMcp;
      const client = await connectPlatformMcp({ url, headers, fetch });
      const result = await client.callTool({
        name: "invoke_operation",
        arguments: {
          operation_id: "inviteMember",
          path_params: { orgId: owner.orgId },
          body: { email: `guest${invited.length}@example.test`, role: "member" },
        },
      });
      await client.close();
      invited.push(JSON.stringify(result.content));
      return answer(input);
    });
  });

  const send = async (headers: Record<string, string>) => {
    const res = await deps.dispatch(
      new Request(`http://localhost/api/orgs/${owner.orgId}/chat`, {
        method: "POST",
        headers: { ...authHeaders(owner), "content-type": "application/json", ...headers },
        body: JSON.stringify({
          id: sessionId,
          message: { id: "m1", role: "user", parts: [{ type: "text", text: "lance l'agent" }] },
        }),
      }),
    );
    expect(res.status, await res.clone().text()).toBe(202);
    await settle();
  };
  const settle = async () => {
    while ((await drainTurns(5_000)) > 0);
  };
  const wake = async () => {
    await seedRun({
      packageId: null,
      orgId: owner.orgId,
      spaceId: owner.defaultSpaceId,
      userId: owner.user.id,
      status: "success",
      completedAt: new Date(),
      originChatSessionId: sessionId,
      chatEndOwed: true,
    });
    await wakeConversation(deps, { orgId: owner.orgId, sessionId });
    await settle();
  };

  it("is refused what the previewed role may not do, as the send was", async () => {
    await send({ [VIEW_AS_HEADER]: persona });
    await wake();
    expect(invited).toHaveLength(2);
    for (const answer of invited) expect(answer).toContain("not_granted");
  });

  it("does it once a later send left the preview", async () => {
    await send({ [VIEW_AS_HEADER]: persona });
    await send({});
    await wake();
    expect(invited).toHaveLength(3);
    for (const answer of invited.slice(1)) expect(answer).toMatch(/^\[.*status[\\":]+201/);
  });

  it("does not start when the preview no longer stands: the notice alone", async () => {
    await send({ [VIEW_AS_HEADER]: persona });
    await db
      .update(organizationMembers)
      .set({ role: "member" })
      .where(eq(organizationMembers.userId, owner.user.id));
    await wake();
    expect(invited).toHaveLength(1);
    const entries = await transcriptService.list(owner.orgId, sessionId, { limit: 100 });
    expect(JSON.stringify(entries.at(-1))).toContain("run_notice");
  });

  it("refuses a wake that names another preview than the stored one", async () => {
    await send({ [VIEW_AS_HEADER]: persona });
    const res = await withWakeBearer({ user: owner.user, sessionId }, (authorization) =>
      deps.dispatch(
        new Request(`http://localhost/api/orgs/${owner.orgId}/chat`, {
          method: "POST",
          headers: { Authorization: authorization },
        }),
      ),
    );
    expect(res.status).toBe(409);
    expect(asRecordOrNull(await res.json())?.code).toBe("chat_turn_scope_changed");
  });
});
