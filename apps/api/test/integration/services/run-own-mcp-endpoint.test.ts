// SPDX-License-Identifier: Apache-2.0

/**
 * A run whose remote integration is this instance's own MCP endpoint: its exchanges go through
 * the credential proxy (the connection's credential injected) and are served in-process, carrying
 * the run and the model's tool call as the origin of a run they launch. The same launch from an
 * external MCP client records none; a server elsewhere (another port, a redirect to the endpoint)
 * is reached over the network.
 */

import { readTranscriptEntryEvent } from "@appstrate/afps-runtime/events";
import type { RunEvent } from "@appstrate/afps-runtime/types";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { eq, ne } from "drizzle-orm";
import { runs } from "@appstrate/db/schema";
import { getEnv } from "@appstrate/env";
import { PLATFORM_INTEGRATION_ID, type ResolvedConnectionMap } from "@appstrate/core/integration";
import type { IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";
import { START_RUN_NOT_YOURS_TO_ANSWER } from "@appstrate/core/start-run-client";
import { actorFromIds } from "../../../src/lib/actor.ts";
import { getMcpOrgResourceUri } from "../../../src/lib/audiences.ts";
import {
  openRunToolSources,
  type RunToolHost,
} from "../../../src/services/run-loop/tool-sources/index.ts";
import {
  inProcessRunTransport,
  setInProcessRunTransport,
} from "../../../src/services/run-launcher/run-transport.ts";
import { readRunContext } from "../../../src/services/run-context.ts";
import { activatePackage } from "../../../src/services/space-packages.ts";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedAgent, seedRun } from "../../helpers/seed.ts";
import {
  bearerApiKeyAuth,
  seedProxyConnection,
  seedProxyIntegration,
} from "../../helpers/credential-proxy-fixtures.ts";
import { textOnly } from "../../helpers/fake-mcp-server.ts";
import { remoteIntegrationManifest } from "../../helpers/integration-manifests.ts";
import { allowLoopbackOAuthEgress } from "../../helpers/strict-authorization-server.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import {
  inlineAgentManifest,
  seedDefaultOrgModel,
  waitForRunPipelineSettled,
} from "../../helpers/run-connection-fixtures.ts";
import {
  MCP_ACCEPT,
  mcpRpc,
  mintMcpInstanceToken,
  type JsonRpcEnvelope,
} from "../../helpers/mcp.ts";
import { assistantOf } from "../../helpers/assistant.ts";
import { everyPermission, messageHeaders } from "../../helpers/message-headers.ts";
import { seedConversation, seedMessage } from "../../helpers/message-fixtures.ts";
import { registerTestPlatformApp } from "../../helpers/platform-app.ts";
import { scriptModel, seedScriptedModel } from "../../helpers/scripted-model.ts";

const app = getTestApp();
await registerTestPlatformApp();

const ID = "@acme/self";
const AGENT = "@acme/agent";
const LAUNCH = {
  kind: "inline",
  manifest: inlineAgentManifest(),
  prompt: "Résume la situation.",
  wait: 0,
};

/** A server elsewhere: records what reaches it, refuses it or redirects it to `redirectTo`. */
let elsewhere: ReturnType<typeof Bun.serve>;
const elsewhereHits: string[] = [];
let redirectTo: string | null = null;

let restoreEgress: () => void;

beforeAll(() => {
  restoreEgress = allowLoopbackOAuthEgress();
  elsewhere = Bun.serve({
    port: 0,
    fetch: (req) => {
      elsewhereHits.push(new URL(req.url).pathname);
      return redirectTo
        ? new Response(null, { status: 307, headers: { location: redirectTo } })
        : new Response("no", { status: 401 });
    },
  });
});

afterAll(() => {
  void elsewhere.stop(true);
  restoreEgress();
});

describe("a run calling the platform's own MCP endpoint", () => {
  let ctx: TestContext;
  let token: string;
  let host: RunToolHost;
  let restoreSystemPackages: () => void;
  const appOrigin = new URL(getEnv().APP_URL).origin;

  beforeEach(async () => {
    await truncateAll();
    elsewhereHits.length = 0;
    redirectTo = null;
    restoreSystemPackages = await installRuntimeBoundSystemPackages();
    ctx = await createTestContext({ orgSlug: "ownmcp" });
    await seedDefaultOrgModel(ctx);
    token = await mintMcpInstanceToken(app, ctx);
  }, 30_000);

  afterEach(async () => {
    // The parent is a seeded row no pipeline ends.
    if (host) await db.update(runs).set({ status: "failed" }).where(eq(runs.id, host.id));
    await waitForRunPipelineSettled();
    restoreSystemPackages();
  }, 30_000);

  /** The integration at `url`, its connection holding the MCP token, and a running run bound to it. */
  async function seedParentRun(url: string, authorizedUris: string[]) {
    await seedProxyIntegration(
      ctx,
      remoteIntegrationManifest({
        name: ID,
        url,
        tools_policy: { start_run: {} },
        auths: { api_key: bearerApiKeyAuth(authorizedUris) },
      }),
    );
    const connectionId = await seedProxyConnection(ctx, ID, "api_key", { token });
    await seedAgent({
      id: AGENT,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      draftManifest: {
        name: AGENT,
        version: "1.0.0",
        type: "agent",
        schema_version: "0.1",
        display_name: "Parent agent",
        dependencies: { integrations: { [ID]: "^1.0.0" } },
      },
    });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, AGENT);
    const resolvedConnections: ResolvedConnectionMap = {
      [ID]: [{ connectionId, source: "member_pin", label: "acct-1", accountId: "acct-1" }],
    };
    const run = await seedRun({
      packageId: AGENT,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
      status: "running",
      resolvedConnections,
    });
    host = {
      id: run.id,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      packageId: AGENT,
      versionRef: null,
      userId: ctx.user.id,
      endUserId: null,
      ofAssistant: false,
      runOrigin: "platform",
      actor: actorFromIds(ctx.user.id, null),
      apiKeyId: null,
      resolvedConnections,
      resolvedIntegrationVersions: null,
      platformCeiling: null,
    };
    const spec: IntegrationSpawnSpec = {
      integrationId: ID,
      namespace: "self",
      connection: { id: connectionId, label: "acct-1", accountId: "acct-1" },
      sourceKind: "remote",
      manifest: { name: ID, version: "1.0.0", server: { url } },
      spawnEnv: {},
      toolAllowlist: ["start_run"],
      hiddenTools: [],
      blockedTools: [],
    };
    return spec;
  }

  type Registered = {
    name: string;
    execute: (id: string, params: unknown, signal?: AbortSignal) => Promise<unknown>;
  };

  /** Opens the run's sources; returns its tools and the integrations that did not start. */
  async function openSources(spec: IntegrationSpawnSpec) {
    const notStarted: string[] = [];
    const sources = await openRunToolSources({
      host,
      specs: [spec],
      requiredIntegrationIds: new Set(),
      signal: new AbortController().signal,
      emit: (event) => {
        const read = readTranscriptEntryEvent(event as RunEvent);
        if (
          read?.ok &&
          read.entry.kind === "step" &&
          read.entry.data.code === "integration_unavailable"
        ) {
          notStarted.push(String(read.entry.data.integration_id));
        }
      },
      connectDeadlineMs: 10_000,
      finishResult: textOnly,
      finishAppstrateResult: textOnly,
      onRequiredFailure: () => {},
    });
    const tools = new Map<string, Registered>();
    for (const factory of sources.factories) {
      void factory({
        registerTool: (tool: Registered) => tools.set(tool.name, tool),
        on: () => {},
      } as never);
    }
    return { sources, tools, notStarted };
  }

  /** The arguments of `start_run` for the assistant of the person whose token the integration holds. */
  async function assistantLaunch() {
    const { packageId, scope } = await assistantOf(ctx);
    const [owner, name] = packageId.split("/");
    return {
      kind: "agent",
      scope: owner,
      name,
      space_id: scope.spaceId,
      input: { message: "What do you remember?" },
      wait: 0,
    };
  }

  /** Every run but the parent, with its origin. */
  const childRuns = () =>
    db
      .select({
        id: runs.id,
        originRunId: runs.originRunId,
        originChatSessionId: runs.originChatSessionId,
        originToolCallId: runs.originToolCallId,
      })
      .from(runs)
      .where(ne(runs.id, host.id));

  it("launches through the run's tool a child run that records the run and its tool call", async () => {
    const spec = await seedParentRun(getMcpOrgResourceUri(ctx.orgId), [`${appOrigin}/**`]);
    const { sources, tools, notStarted } = await openSources(spec);
    try {
      expect(notStarted).toEqual([]);
      await tools.get("self__start_run")!.execute("toolu_parent_1", LAUNCH);
      const children = await childRuns();
      expect(children).toHaveLength(1);
      expect(children[0]).toMatchObject({
        originRunId: host.id,
        originChatSessionId: null,
        originToolCallId: "toolu_parent_1",
      });
      // The parent's deletion detaches the child; the call id stays, so the child still names nobody.
      await db.delete(runs).where(eq(runs.id, host.id));
      const [detached] = await db
        .select({ originRunId: runs.originRunId, originToolCallId: runs.originToolCallId })
        .from(runs)
        .where(eq(runs.id, children[0]!.id));
      expect(detached).toEqual({ originRunId: null, originToolCallId: "toolu_parent_1" });
      expect(
        await readRunContext({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, children[0]!.id),
      ).toMatchObject({ launched_by: "direct", person: null });
    } finally {
      await sources.close();
    }
    // Nothing went over the network to another server.
    expect(elsewhereHits).toEqual([]);
  }, 60_000);

  it("is told that a run it launched there waits for the person, and may not answer it", async () => {
    const transport = inProcessRunTransport();
    const modelId = await seedScriptedModel(ctx.orgId);
    scriptModel(async () => ({
      name: "ask_user",
      arguments: { questions: [{ question: "Which period?" }] },
    }));
    const spec = await seedParentRun(getMcpOrgResourceUri(ctx.orgId), [`${appOrigin}/**`]);
    const { sources, tools } = await openSources(spec);
    const startRun = async (args: Record<string, unknown>) =>
      JSON.stringify(await tools.get("self__start_run")!.execute("toolu_1", args));
    try {
      const manifest = {
        ...inlineAgentManifest([PLATFORM_INTEGRATION_ID]),
        integrations_configuration: { [PLATFORM_INTEGRATION_ID]: { tools: ["ask_user"] } },
      };
      const asked = await startRun({ ...LAUNCH, manifest, modelId, wait: 30 });
      expect(asked).toContain("input_required");
      expect(asked).toContain(START_RUN_NOT_YOURS_TO_ANSWER);
      expect(asked).not.toContain("previous_response_id");
      const [child] = await childRuns();
      const answer = { kind: "answer", previous_response_id: child!.id, answer: "Monthly" };
      const refused = await startRun(answer).catch(String);
      expect(refused).toContain("run_answer_not_yours");
    } finally {
      setInProcessRunTransport(transport);
      await sources.close();
    }
  }, 60_000);

  it("launches no assistant from a run, which reaches it with its person's own token", async () => {
    const spec = await seedParentRun(getMcpOrgResourceUri(ctx.orgId), [`${appOrigin}/**`]);
    const { sources, tools } = await openSources(spec);
    try {
      const launch = tools.get("self__start_run")!.execute("toolu_1", await assistantLaunch());
      const answer = await launch.then(JSON.stringify, String);
      expect(answer).toContain("assistant_not_launchable_here");
      expect(await childRuns()).toEqual([]);
    } finally {
      await sources.close();
    }
  }, 60_000);

  it("knows a conversation through the same integration: no assistant, and its message is the origin", async () => {
    await seedParentRun(getMcpOrgResourceUri(ctx.orgId), [`${appOrigin}/**`]);
    const message = await seedMessage(ctx, null, await seedConversation(ctx));
    const headers = messageHeaders(ctx, ctx.orgId, {
      permissions: everyPermission(),
      run: { id: message.id, injectedSkills: { skills: {} } },
    });
    const call = async (args: Record<string, unknown>) => {
      const { envelope } = await mcpRpc(app)(headers, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "call_integration_tool",
          arguments: {
            space_id: ctx.defaultSpaceId,
            tool: "acme_self__start_run",
            arguments: args,
          },
        },
      });
      return JSON.stringify(envelope);
    };
    expect(await call(await assistantLaunch())).toContain("assistant_not_launchable_here");
    const others = async () => (await childRuns()).filter(({ id }) => id !== message.id);
    expect(await others()).toEqual([]);
    const launched = await call(LAUNCH);
    expect(await others(), launched).toMatchObject([{ originRunId: message.id }]);
  }, 60_000);

  it("records no origin for the same launch from an external MCP client, whatever it sends", async () => {
    await seedParentRun(getMcpOrgResourceUri(ctx.orgId), [`${appOrigin}/**`]);
    const forged = {
      Authorization: `Bearer ${token}`,
      "content-type": "application/json",
      Accept: MCP_ACCEPT,
      "x-appstrate-origin-run-id": host.id,
      "x-appstrate-origin-tool-call-id": "toolu_forged",
      "x-appstrate-dispatch-origin": JSON.stringify({ runId: host.id, toolCallId: "toolu_forged" }),
    };
    const call = (id: number, args: Record<string, unknown>) =>
      app.request(`/api/mcp/o/${ctx.orgId}`, {
        method: "POST",
        headers: forged,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name: "start_run", arguments: args },
        }),
      });
    const launched = (await (await call(1, LAUNCH)).json()) as JsonRpcEnvelope;
    expect(launched.result?.isError).toBeFalsy();
    // Origin fields among the arguments launch nothing either, or launch with no origin.
    await call(2, { ...LAUNCH, origin_run_id: host.id, origin_tool_call_id: "toolu_forged" });
    const children = await childRuns();
    expect(children.length).toBeGreaterThanOrEqual(1);
    for (const child of children) {
      expect(child).toMatchObject({
        originRunId: null,
        originChatSessionId: null,
        originToolCallId: null,
      });
    }
  }, 60_000);

  it("reaches the endpoint's path on another port over the network", async () => {
    const other = `${new URL(appOrigin).protocol}//${new URL(appOrigin).hostname}:${elsewhere.port}`;
    const spec = await seedParentRun(`${other}/api/mcp/o/${ctx.orgId}`, [`${other}/**`]);
    const { sources, notStarted } = await openSources(spec);
    try {
      expect(notStarted).toEqual([ID]);
    } finally {
      await sources.close();
    }
    expect(elsewhereHits).toContain(`/api/mcp/o/${ctx.orgId}`);
    expect(await childRuns()).toEqual([]);
  }, 30_000);

  it("never serves in-process a redirect from another server to the endpoint", async () => {
    const other = `http://127.0.0.1:${elsewhere.port}`;
    redirectTo = getMcpOrgResourceUri(ctx.orgId);
    const spec = await seedParentRun(`${other}/mcp`, [`${other}/**`]);
    const { sources, notStarted } = await openSources(spec);
    try {
      expect(notStarted).toEqual([ID]);
    } finally {
      await sources.close();
    }
    expect(elsewhereHits).toContain("/mcp");
    expect(await childRuns()).toEqual([]);
  }, 30_000);
});
