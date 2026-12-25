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
import type { ResolvedConnectionMap } from "@appstrate/core/integration";
import type { IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";
import { actorFromIds } from "../../../src/lib/actor.ts";
import { getMcpOrgResourceUri } from "../../../src/lib/audiences.ts";
import {
  openRunToolSources,
  type RunToolHost,
} from "../../../src/services/run-loop/tool-sources/index.ts";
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
import { remoteIntegrationManifest } from "../../helpers/integration-manifests.ts";
import { allowLoopbackOAuthEgress } from "../../helpers/strict-authorization-server.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import {
  inlineAgentManifest,
  seedDefaultOrgModel,
  waitForRunPipelineSettled,
} from "../../helpers/run-connection-fixtures.ts";
import { MCP_ACCEPT, mintMcpInstanceToken, type JsonRpcEnvelope } from "../../helpers/mcp.ts";
import { registerTestPlatformApp } from "../../helpers/platform-app.ts";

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
      runOrigin: "platform",
      actor: actorFromIds(ctx.user.id, null),
      apiKeyId: null,
      resolvedConnections,
      resolvedIntegrationVersions: null,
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
      finishResult: async (result) => ({
        content: result.content.map((c) => ({
          type: "text" as const,
          text: (c as { text?: string }).text ?? "",
        })),
        details: undefined,
      }),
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
      // The connected account is not necessarily the person served: the child names nobody.
      const context = () =>
        readRunContext({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, children[0]!.id);
      expect(await context()).toMatchObject({ launched_by: "run", person: null });
      // The parent's deletion detaches the child; the call id stays, so the child still names nobody.
      await db.delete(runs).where(eq(runs.id, host.id));
      const [detached] = await db
        .select({ originRunId: runs.originRunId, originToolCallId: runs.originToolCallId })
        .from(runs)
        .where(eq(runs.id, children[0]!.id));
      expect(detached).toEqual({ originRunId: null, originToolCallId: "toolu_parent_1" });
      expect(await context()).toMatchObject({ launched_by: "direct", person: null });
    } finally {
      await sources.close();
    }
    // Nothing went over the network to another server.
    expect(elsewhereHits).toEqual([]);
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
