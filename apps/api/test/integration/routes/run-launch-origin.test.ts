// SPDX-License-Identifier: Apache-2.0

/**
 * What launched a run (`runs.origin_*`, #2715) is written at creation from the server-side
 * context of an in-process dispatch, never from the request: the chat hands its tool call to
 * `inProcess.dispatch`, the MCP router forwards it to every route a tool re-enters, and a launch
 * from REST or an external MCP client records none, whatever its headers say. A run a tool call
 * launched is also recorded in its launcher's transcript (a `run_launched` step), in the
 * transaction creating it, so a reader knows the call's run before the call returns.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { and, eq } from "drizzle-orm";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { authHeaders, createTestContext, type TestContext } from "../../helpers/auth.ts";
import { loopbackHeaders } from "../../helpers/loopback.ts";
import { auditEvents, chatSessions, runs, transcriptEntries } from "@appstrate/db/schema";
import {
  inlineAgentManifest,
  seedDefaultOrgModel,
  waitForRunPipelineSettled,
} from "../../helpers/run-connection-fixtures.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import { MCP_ACCEPT, type JsonRpcEnvelope } from "../../helpers/mcp.ts";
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
        chatEndOwed: runs.chatEndOwed,
      })
      .from(runs)
      .where(eq(runs.id, runId));
    return row;
  }

  /** The transcript entries of an owner, with the organization and turn each is recorded under. */
  async function entriesOf(owner: { chatSessionId: string } | { runId: string }) {
    return db
      .select({
        orgId: transcriptEntries.orgId,
        turnId: transcriptEntries.turnId,
        entry: transcriptEntries.entry,
      })
      .from(transcriptEntries)
      .where(
        "runId" in owner
          ? eq(transcriptEntries.runId, owner.runId)
          : eq(transcriptEntries.chatSessionId, owner.chatSessionId),
      )
      .orderBy(transcriptEntries.id);
  }

  async function launchesIn(runId: string) {
    return (await entriesOf({ runId })).filter(
      (row) => row.entry.kind === "step" && row.entry.type === "run_launched",
    );
  }

  async function packageOf(runId: string): Promise<string | null> {
    const [row] = await db
      .select({ packageId: runs.packageId })
      .from(runs)
      .where(eq(runs.id, runId));
    return row!.packageId;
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
    const origin: LaunchOrigin = {
      chatSessionId: sessionId,
      turnId: "trn_inline",
      toolCallId: "toolu_inline",
    };
    const runId = await launchedRunId(
      await dispatchInProcess(inlineRequest(authHeaders(ctx)), { origin }),
    );
    expect(await originOf(runId)).toEqual({
      runId: null,
      chatSessionId: sessionId,
      toolCallId: "toolu_inline",
      chatEndOwed: true,
    });

    const dto = await app.request(`/api/runs/${runId}`, { headers: authHeaders(ctx) });
    expect(await dto.json()).toMatchObject({
      origin_run_id: null,
      origin_chat_session_id: sessionId,
      origin_tool_call_id: "toolu_inline",
    });
    // The conversation's turn learns the run when it is created, not when the call returns.
    expect(await entriesOf({ chatSessionId: sessionId })).toEqual([
      {
        orgId: ctx.orgId,
        turnId: "trn_inline",
        entry: {
          kind: "step",
          type: "run_launched",
          level: "info",
          data: {
            tool_call_id: "toolu_inline",
            runId,
            spaceId: ctx.defaultSpaceId,
            packageId: await packageOf(runId),
          },
        },
      },
    ]);
    // Deleting the conversation detaches the run; the call id stays, naming a call of no origin.
    await db.delete(chatSessions).where(eq(chatSessions.id, sessionId));
    expect(await originOf(runId)).toEqual({
      runId: null,
      chatSessionId: null,
      toolCallId: "toolu_inline",
      chatEndOwed: true,
    });
  });

  it("carries the origin through the MCP router to the route a tool re-enters", async () => {
    const origin: LaunchOrigin = {
      chatSessionId: sessionId,
      turnId: "trn_mcp",
      toolCallId: "toolu_mcp",
    };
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
      chatEndOwed: true,
    });
  });

  it("records a run launched by a run's tool call in the launching run's transcript", async () => {
    const parent = await launchedRunId(await dispatchInProcess(inlineRequest(authHeaders(ctx))));
    expect(await launchesIn(parent)).toEqual([]);
    const origin: LaunchOrigin = { runId: parent, toolCallId: "toolu_child" };
    const child = await launchedRunId(
      await dispatchInProcess(inlineRequest(authHeaders(ctx)), { origin }),
    );
    expect(await launchesIn(parent)).toEqual([
      {
        orgId: ctx.orgId,
        turnId: parent,
        entry: {
          kind: "step",
          type: "run_launched",
          level: "info",
          data: {
            tool_call_id: "toolu_child",
            runId: child,
            spaceId: ctx.defaultSpaceId,
            packageId: await packageOf(child),
          },
        },
      },
    ]);
  });

  it("records the launch in the launching run's own organization", async () => {
    const parent = await launchedRunId(await dispatchInProcess(inlineRequest(authHeaders(ctx))));
    const other = await createTestContext({ orgSlug: "launchorigin-other" });
    await seedDefaultOrgModel(other);
    const child = await launchedRunId(
      await dispatchInProcess(inlineRequest(authHeaders(other)), {
        origin: { runId: parent, toolCallId: "toolu_across" },
      }),
    );
    expect(await launchesIn(parent)).toMatchObject([
      { orgId: ctx.orgId, entry: { data: { tool_call_id: "toolu_across", runId: child } } },
    ]);
  });

  it("launches with no origin, and notes nothing, when the conversation or run behind it is gone", async () => {
    const gone: LaunchOrigin[] = [
      { chatSessionId: "chs_deleted", turnId: "trn_gone", toolCallId: "toolu_gone" },
      { runId: "run_deleted", toolCallId: "toolu_gone" },
    ];
    for (const origin of gone) {
      const runId = await launchedRunId(
        await dispatchInProcess(inlineRequest(authHeaders(ctx)), { origin }),
      );
      expect(await originOf(runId)).toEqual({
        runId: null,
        chatSessionId: null,
        toolCallId: null,
        chatEndOwed: false,
      });
    }
    expect(await entriesOf({ chatSessionId: "chs_deleted" })).toEqual([]);
    expect(await entriesOf({ runId: "run_deleted" })).toEqual([]);
  });

  it("records no launch without a tool call", async () => {
    const origin: LaunchOrigin = { chatSessionId: sessionId, turnId: "trn_none", toolCallId: null };
    const runId = await launchedRunId(
      await dispatchInProcess(inlineRequest(authHeaders(ctx)), { origin }),
    );
    expect(await originOf(runId)).toMatchObject({ chatSessionId: sessionId, toolCallId: null });
    expect(await entriesOf({ chatSessionId: sessionId })).toEqual([]);
  });

  it("records no launch when the run is not created", async () => {
    const origin: LaunchOrigin = {
      chatSessionId: sessionId,
      turnId: "trn_refused",
      toolCallId: "toolu_refused",
    };
    const res = await dispatchInProcess(
      inlineRequest(authHeaders(ctx), { ...INLINE_BODY, manifest: { name: 1 } }),
      { origin },
    );
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await entriesOf({ chatSessionId: sessionId })).toEqual([]);
  });

  it("records the runner an inline launch names, and the launch in the audit log", async () => {
    const res = await app.request(
      inlineRequest({
        ...authHeaders(ctx),
        "X-Appstrate-Runner-Name": "ci / nightly",
        "X-Appstrate-Runner-Kind": "github-action",
      }),
    );
    expect(res.status).toBe(201);
    const run = (await res.json()) as { id: string; packageId: string };
    expect(run).toMatchObject({ runner_name: "ci / nightly", runner_kind: "github-action" });
    const audited = await db
      .select({ actorId: auditEvents.actorId, after: auditEvents.after })
      .from(auditEvents)
      .where(and(eq(auditEvents.action, "run.triggered"), eq(auditEvents.resourceId, run.id)));
    expect(audited).toEqual([
      {
        actorId: ctx.user.id,
        after: { packageId: run.packageId, versionLabel: null, origin: "inline" },
      },
    ]);
  });

  it("answers a launch with no tool call counted yet and no run below it", async () => {
    const res = await app.request(inlineRequest(authHeaders(ctx)));
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ tool_call_count: 0, sub_runs: null });
  });

  it("answers a launch with the run that made it", async () => {
    const parent = await launchedRunId(await dispatchInProcess(inlineRequest(authHeaders(ctx))));
    const res = await dispatchInProcess(inlineRequest(authHeaders(ctx)), {
      origin: { runId: parent, toolCallId: "toolu_child" },
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({
      origin_run_id: parent,
      origin_run: {
        id: parent,
        spaceId: ctx.defaultSpaceId,
        packageId: await packageOf(parent),
        package_ephemeral: true,
      },
    });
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
    expect(await originOf(runId)).toEqual({
      runId: null,
      chatSessionId: null,
      toolCallId: null,
      chatEndOwed: false,
    });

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
      chatEndOwed: false,
    });
    expect(await entriesOf({ chatSessionId: sessionId })).toEqual([]);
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
