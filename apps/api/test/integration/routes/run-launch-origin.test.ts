// SPDX-License-Identifier: Apache-2.0

/**
 * What launched a run (`runs.origin_*`, #2715) is written at creation from the server-side
 * context of an in-process dispatch, never from the request: the chat hands its tool call to
 * `inProcess.dispatch`, the MCP router forwards it to every route a tool re-enters, and a launch
 * from REST or an external MCP client records none, whatever its headers say.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { eq } from "drizzle-orm";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { authHeaders, createTestContext, type TestContext } from "../../helpers/auth.ts";
import { loopbackHeaders } from "../../helpers/loopback.ts";
import { chatSessions, runs } from "@appstrate/db/schema";
import {
  inlineAgentManifest,
  seedDefaultOrgModel,
  waitForRunPipelineSettled,
} from "../../helpers/run-connection-fixtures.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import { MCP_ACCEPT, mintMcpInstanceToken, type JsonRpcEnvelope } from "../../helpers/mcp.ts";
import { registerTestPlatformApp } from "../../helpers/platform-app.ts";
import { dispatchInProcess } from "../../../src/lib/platform-app.ts";
import { internalDispatchHeader } from "../../../src/lib/internal-dispatch.ts";
import type { LaunchOrigin } from "@appstrate/core/module";

const app = getTestApp();
await registerTestPlatformApp();

const INLINE_BODY = { manifest: inlineAgentManifest(), prompt: "Résume la situation." };

describe("run launch origin", () => {
  let ctx: TestContext;
  let sessionId: string;
  let restoreSystemPackages: () => void;

  beforeEach(async () => {
    await truncateAll();
    restoreSystemPackages = await installRuntimeBoundSystemPackages();
    ctx = await createTestContext({ orgSlug: "launchorigin" });
    await seedDefaultOrgModel(ctx);
    sessionId = `chs_${crypto.randomUUID()}`;
    await db.insert(chatSessions).values({ id: sessionId, orgId: ctx.orgId, userId: ctx.user.id });
  });

  afterEach(async () => {
    await waitForRunPipelineSettled();
    restoreSystemPackages();
  });

  async function originOf(runId: string) {
    const [row] = await db
      .select({
        runId: runs.originRunId,
        chatSessionId: runs.originChatSessionId,
        toolCallId: runs.originToolCallId,
      })
      .from(runs)
      .where(eq(runs.id, runId));
    return row;
  }

  async function launchedRunId(res: Response): Promise<string> {
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }

  function inlineRequest(headers: Record<string, string>, body: unknown = INLINE_BODY): Request {
    return new Request("http://localhost/api/runs/inline", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  /** `invoke_operation runInline` on the organization's MCP endpoint, through `send`. */
  async function launchThroughMcp(
    send: (request: Request) => Promise<Response>,
    headers: Record<string, string>,
  ): Promise<string> {
    const res = await send(
      new Request(`http://localhost/api/mcp/o/${ctx.orgId}`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json", Accept: MCP_ACCEPT },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "invoke_operation",
            arguments: {
              operation_id: "runInline",
              space_id: ctx.defaultSpaceId,
              body: INLINE_BODY,
            },
          },
        }),
      }),
    );
    const envelope = (await res.json()) as JsonRpcEnvelope;
    const content = (envelope.result?.content as Array<{ text: string }>) ?? [];
    const result = JSON.parse(content[0]!.text) as { status: number; body: { id: string } };
    expect(result.status).toBe(201);
    return result.body.id;
  }

  it("records the chat tool call that launched an inline run in-process", async () => {
    const origin: LaunchOrigin = { chatSessionId: sessionId, toolCallId: "toolu_inline" };
    const runId = await launchedRunId(
      await dispatchInProcess(inlineRequest(authHeaders(ctx)), { origin }),
    );
    expect(await originOf(runId)).toEqual({
      runId: null,
      chatSessionId: sessionId,
      toolCallId: "toolu_inline",
    });

    const dto = await app.request(`/api/runs/${runId}`, { headers: authHeaders(ctx) });
    expect(await dto.json()).toMatchObject({
      origin_run_id: null,
      origin_chat_session_id: sessionId,
      origin_tool_call_id: "toolu_inline",
    });
    // Deleting the conversation detaches the run; the call id stays, naming a call of no origin.
    await db.delete(chatSessions).where(eq(chatSessions.id, sessionId));
    expect(await originOf(runId)).toEqual({
      runId: null,
      chatSessionId: null,
      toolCallId: "toolu_inline",
    });
  });

  it("carries the origin through the MCP router to the route a tool re-enters", async () => {
    const origin: LaunchOrigin = { chatSessionId: sessionId, toolCallId: "toolu_mcp" };
    const bearer = loopbackHeaders(ctx, ctx.orgId, {
      orgRole: "owner",
      permissions: ["mcp:read", "mcp:invoke", "agents:read", "agents:write", "agents:run"],
      chatSessionId: sessionId,
    });
    const runId = await launchThroughMcp(
      (request) => dispatchInProcess(request, { origin }),
      bearer,
    );
    expect(await originOf(runId)).toEqual({
      runId: null,
      chatSessionId: sessionId,
      toolCallId: "toolu_mcp",
    });
  });

  it("records no origin for an external MCP client's launch", async () => {
    const token = await mintMcpInstanceToken(app, ctx);
    const runId = await launchThroughMcp(async (request) => app.request(request), {
      Authorization: `Bearer ${token}`,
    });
    expect(await originOf(runId)).toEqual({ runId: null, chatSessionId: null, toolCallId: null });
  });

  it("records no origin for a REST launch, whatever headers it sends", async () => {
    const forged = {
      ...authHeaders(ctx),
      "x-appstrate-origin-chat-session-id": sessionId,
      "x-appstrate-origin-tool-call-id": "toolu_forged",
      "x-appstrate-dispatch-origin": JSON.stringify({ chatSessionId: sessionId }),
      [internalDispatchHeader()[0]]: "forged",
    };
    const runId = await launchedRunId(await app.request(inlineRequest(forged)));
    expect(await originOf(runId)).toEqual({ runId: null, chatSessionId: null, toolCallId: null });

    // The chat's own bearer sent over HTTP names its conversation, and still launches no origin.
    const bearer = loopbackHeaders(ctx, ctx.orgId, {
      orgRole: "owner",
      permissions: ["agents:read", "agents:write", "agents:run"],
      chatSessionId: sessionId,
    });
    const viaBearer = await launchedRunId(
      await app.request(inlineRequest({ ...bearer, "X-Space-Id": ctx.defaultSpaceId })),
    );
    expect(await originOf(viaBearer)).toEqual({
      runId: null,
      chatSessionId: null,
      toolCallId: null,
    });
  });

  it("refuses an origin in the launch body", async () => {
    const res = await app.request(
      inlineRequest(authHeaders(ctx), {
        ...INLINE_BODY,
        origin_chat_session_id: sessionId,
        origin_tool_call_id: "toolu_forged",
      }),
    );
    expect(res.status).toBe(400);
    expect(await db.select({ id: runs.id }).from(runs)).toEqual([]);
  });
});
