// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * A run whose agent declares no local-source integration executes its loop in this process
 * (`run-launcher/in-process.ts`). These tests drive `executeAgentInBackground` end to end — a
 * real Pi session, real ingestion, real finalize — against a scripted OpenAI-compatible
 * endpoint served on loopback: no real model is called.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { and, asc, eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { llmUsage, packages, runLogs, runs } from "@appstrate/db/schema";
import { encrypt } from "@appstrate/connect";
import { OAUTH_REFRESH_LEAD_MS, type IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";
import type { ExecutionContext } from "@appstrate/afps-runtime/types";
import { PLATFORM_MODEL_TRANSPORT, PiRunner, type PiRunnerOptions } from "@appstrate/runner-pi";
import { createLargeResultStore } from "@appstrate/runner-pi/large-result";
import { forgetProtocolEras } from "@appstrate/mcp-transport/testing";
import {
  executeAgentInBackground,
  runsInProcess,
} from "../../../src/services/run-launcher/execute-background.ts";
import type { AppstrateRunPlan } from "../../../src/services/run-launcher/types.ts";
import {
  runAgentInProcess,
  type InProcessRunDeps,
} from "../../../src/services/run-launcher/in-process.ts";
import {
  IN_PROCESS_PLATFORM_ORIGIN,
  inProcessRunTransport,
  setInProcessRunTransport,
} from "../../../src/services/run-launcher/run-transport.ts";
import { signRunToken } from "../../../src/lib/run-token.ts";
import { badGateway, gone } from "../../../src/lib/errors.ts";
import { streamRunFile } from "../../../src/services/run-workspace-storage.ts";
import type { LoadedPackage } from "../../../src/types/index.ts";
import { mintSinkCredentials } from "../../../src/lib/mint-sink-credentials.ts";
import { abortRun, isHostedRun } from "../../../src/services/run-tracker.ts";
import { acquireRunSlot, runGateStats } from "../../../src/services/run-loop/run-gate.ts";
import { createRunResourceResolver } from "../../../src/services/run-loop/bundle-resources.ts";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll } from "../../helpers/db.ts";
import { authHeaders, createTestContext, type TestContext } from "../../helpers/auth.ts";
import { logger } from "../../../src/lib/logger.ts";
import { seedAgent, seedOrgModel, seedOrgModelProviderKey, seedRun } from "../../helpers/seed.ts";
import { defaultTestAgentResources } from "../../helpers/run-resources.ts";
import {
  registerTestOAuthProvider,
  TEST_OAUTH_PROVIDER_ID,
} from "../../helpers/test-oauth-provider.ts";
import { allowLoopbackOAuthEgress } from "../../helpers/strict-authorization-server.ts";
import {
  bearerApiKeyAuth,
  seedProxyConnection,
  seedProxyIntegration,
} from "../../helpers/credential-proxy-fixtures.ts";
import {
  apiIntegrationManifest,
  remoteIntegrationManifest,
} from "../../helpers/integration-manifests.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import { sidecarToolNames } from "../../helpers/sidecar-tool-names.ts";
import { resolveIntegrationSpawns } from "../../helpers/spawn-resolver.ts";
import { startFakeMcpServer, type FakeMcpServer } from "../../helpers/fake-mcp-server.ts";

getTestApp();

const AGENT = "@acme/in-process-agent";
const SKILL = "@acme/house-style";
const REMOTE = "@acme/docs";
const SKILL_TEXT = "Always answer in one sentence.";

// ---------------------------------------------------------------------------
// Scripted OpenAI-compatible endpoint
// ---------------------------------------------------------------------------

type Turn =
  | { text: string }
  /** Answers `text`, holding the answer until `held` settles: before its headers, or after its first frame. */
  | { text: string; held: Promise<unknown>; at: "headers" | "body" }
  /** `name` may pick among the tools the request declares. */
  | { toolCall: { name: string | ((declared: string[]) => string); args: unknown } }
  | { hang: true }
  | { status: number };

interface ModelServer {
  origin: string;
  turns: Turn[];
  /** `aborted`: the caller went away before the answer was sent. */
  requests: Array<{ path: string; authorization: string | null; body: unknown; aborted: boolean }>;
  /** Called with each request's index once it is recorded. */
  onRequest?: (index: number) => void;
  stop(): void;
}

function sse(chunks: unknown[]): Response {
  const body = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

function startModelServer(): ModelServer {
  const state: ModelServer = { origin: "", turns: [], requests: [], stop: () => {} };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const request = {
        path: url.pathname,
        authorization: req.headers.get("authorization"),
        body: (await req.json().catch(() => null)) as unknown,
        aborted: false,
      };
      req.signal.addEventListener("abort", () => {
        request.aborted = true;
      });
      state.requests.push(request);
      state.onRequest?.(state.requests.length - 1);
      const turn = state.turns.shift() ?? { text: "done" };
      if ("status" in turn) {
        return Response.json(
          { error: { message: `refused (${turn.status})` } },
          { status: turn.status },
        );
      }
      if ("hang" in turn) {
        return new Promise<Response>((resolve) =>
          req.signal.addEventListener("abort", () => resolve(new Response(null, { status: 499 }))),
        );
      }
      const base = { id: "chatcmpl-1", object: "chat.completion.chunk", created: 0, model: "m" };
      const usage = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 };
      if ("toolCall" in turn) {
        return sse([
          {
            ...base,
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_1",
                      type: "function",
                      function: {
                        name:
                          typeof turn.toolCall.name === "string"
                            ? turn.toolCall.name
                            : turn.toolCall.name(
                                (
                                  (
                                    request.body as {
                                      tools?: Array<{ function: { name: string } }>;
                                    }
                                  ).tools ?? []
                                ).map((tool) => tool.function.name),
                              ),
                        arguments: JSON.stringify(turn.toolCall.args),
                      },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          },
          { ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage },
        ]);
      }
      const frames = [
        {
          ...base,
          choices: [
            { index: 0, delta: { role: "assistant", content: turn.text }, finish_reason: null },
          ],
        },
        { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage },
      ];
      if (!("held" in turn)) return sse(frames);
      if (turn.at === "headers") {
        await turn.held;
        return sse(frames);
      }
      const encoder = new TextEncoder();
      const frame = (chunk: unknown) => encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`);
      const { held } = turn;
      return new Response(
        new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(frame(frames[0]));
            await held;
            controller.enqueue(frame(frames[1]));
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  state.origin = `http://127.0.0.1:${server.port}`;
  state.stop = () => server.stop(true);
  return state;
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const encode = (value: string) => new TextEncoder().encode(value);

function buildBundle(rootManifest: Record<string, unknown>): AppstrateRunPlan["bundle"] {
  const packages: AppstrateRunPlan["bundle"]["packages"] = new Map();
  const add = (
    identity: string,
    manifest: Record<string, unknown>,
    files: Record<string, string>,
  ) => {
    const map = new Map<string, Uint8Array>([["manifest.json", encode(JSON.stringify(manifest))]]);
    for (const [path, text] of Object.entries(files)) map.set(path, encode(text));
    packages.set(identity as never, {
      identity: identity as never,
      manifest: manifest as never,
      files: map,
      integrity: "sha256-stub",
    });
  };
  add(`${AGENT}@1.0.0`, rootManifest, { "prompt.md": "Do the task." });
  add(
    `${SKILL}@1.0.0`,
    { name: SKILL, version: "1.0.0", type: "skill" },
    {
      "SKILL.md": `---\nname: house-style\ndescription: How to answer.\n---\n${SKILL_TEXT}`,
    },
  );
  return {
    bundleFormatVersion: "1.0",
    root: `${AGENT}@1.0.0` as never,
    packages,
    integrity: "sha256-stub",
  };
}

const AGENT_MANIFEST = { name: AGENT, version: "1.0.0", type: "agent", timeout: 60 };

function buildPlan(overrides: Partial<AppstrateRunPlan> = {}): AppstrateRunPlan {
  return {
    bundle: buildBundle(AGENT_MANIFEST),
    rawPrompt: "Do the task.",
    runToken: "run-token-for-this-run",
    llmConfig: {
      providerId: "openai",
      piProvider: null,
      dialect: null,
      apiShape: "openai-completions",
      // Allowlisted in the test preload: the launch-time egress check resolves no DNS.
      baseUrl: "https://api.anthropic.test",
      modelId: "gpt-test",
      apiKey: "sk-never-sent",
      label: "Test Model",
      credentialSource: "org",
      aliased: false,
      aliasId: "gpt-test",
      contextWindow: 128_000,
      maxTokens: 4_096,
      cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
    },
    timeout: 60,
    resources: defaultTestAgentResources(),
    ...overrides,
  };
}

let ctx: TestContext;
let model: ModelServer;
let restoreEgress: () => void;

async function seedPendingRun(extra: Partial<Parameters<typeof seedRun>[0]> = {}) {
  const run = await seedRun({
    packageId: AGENT,
    orgId: ctx.orgId,
    spaceId: ctx.defaultSpaceId,
    userId: ctx.user.id,
    status: "pending",
    runOrigin: "platform",
    inferenceRoute: "proxy",
    modelId: "gpt-test",
    sinkSecretEncrypted: encrypt("sink-secret"),
    sinkExpiresAt: new Date(Date.now() + 3_600_000),
    ...extra,
  });
  return run.id;
}

const LONG_LIVED = () => ({ accessToken: "subscription-token", expiresAt: Date.now() + 3_600_000 });

function launch(
  runId: string,
  plan: AppstrateRunPlan,
  extra: { timeoutBootGraceMs?: number; deps?: InProcessRunDeps } = {},
) {
  const context: ExecutionContext = { runId, input: {}, memories: [] };
  const { deps, ...rest } = extra;
  return executeAgentInBackground({
    runId,
    orgId: ctx.orgId,
    spaceId: ctx.defaultSpaceId,
    agent: { id: AGENT, type: "agent", manifest: AGENT_MANIFEST } as unknown as LoadedPackage,
    context,
    plan,
    sinkCredentials: mintSinkCredentials({ runId, appUrl: "http://platform:3000", ttlSeconds: 60 }),
    inProcess: { resolveOAuthToken: async () => LONG_LIVED(), ...deps },
    ...rest,
  });
}

const statusOf = async (runId: string) =>
  (
    await db.select({ status: runs.status, error: runs.error }).from(runs).where(eq(runs.id, runId))
  )[0];

async function waitForStatus(runId: string, status: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while ((await statusOf(runId))?.status !== status) {
    if (Date.now() > deadline) throw new Error(`run ${runId} never reached ${status}`);
    await Bun.sleep(20);
  }
}

/** Everything the executor holds for a run is given back. */
function expectReleased(runId: string): void {
  expect(isHostedRun(runId)).toBe(false);
  expect(runGateStats().active).toBe(0);
}

/** Waits until the model server (or another fake) has seen what `predicate` reads. */
async function seen(predicate: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`never saw ${what}`);
    await Bun.sleep(10);
  }
}

/**
 * How long a test listens, once a run settled, for a model request its session should not
 * send: the stopped loop used to send its next one within milliseconds.
 */
const STRAY_REQUEST_WINDOW_MS = 300;

/** The test app's transport of in-process runs (`helpers/app.ts`), restored after the file. */
let appTransport: ReturnType<typeof setInProcessRunTransport>;

/** Most suites stand the scripted endpoint in for the run llm-proxy itself. */
function scriptedTransport() {
  return {
    platform: async (request: Request) => {
      const url = new URL(request.url);
      return fetch(`${model.origin}${url.pathname}${url.search}`, {
        method: request.method,
        headers: request.headers,
        body: await request.arrayBuffer(),
        // A caller that goes away closes its request, as over a socket.
        signal: request.signal,
      });
    },
    provider: (request: Request) => fetch(request),
  };
}

beforeAll(() => {
  registerTestOAuthProvider();
  restoreEgress = allowLoopbackOAuthEgress();
  model = startModelServer();
  appTransport = setInProcessRunTransport(scriptedTransport());
});

afterAll(() => {
  setInProcessRunTransport(appTransport);
  model.stop();
  restoreEgress();
});

beforeEach(async () => {
  await truncateAll();
  model.turns.length = 0;
  model.requests.length = 0;
  model.onRequest = undefined;
  ctx = await createTestContext({ orgSlug: "inprocess" });
  await seedAgent({
    id: AGENT,
    homeSpaceId: ctx.defaultSpaceId,
    orgId: ctx.orgId,
    createdBy: ctx.user.id,
    draftManifest: AGENT_MANIFEST,
  });
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("routing rule", () => {
  const spec = (sourceKind: IntegrationSpawnSpec["sourceKind"]): IntegrationSpawnSpec => ({
    integrationId: `@acme/${sourceKind}`,
    namespace: sourceKind,
    sourceKind,
    manifest: { name: `@acme/${sourceKind}`, version: "1.0.0" },
    spawnEnv: {},
    toolAllowlist: [],
  });

  it("keeps a plan starting a local-source integration on the container path", () => {
    expect(runsInProcess({ integrations: [spec("remote"), spec("local")] })).toBe(false);
  });

  it("runs any other plan in process", () => {
    expect(runsInProcess({})).toBe(true);
    expect(runsInProcess({ integrations: [spec("remote"), spec("none")] })).toBe(true);
  });
});

describe("in-process run", () => {
  it("reaches success through real ingestion, reading a skill of its frozen bundle", async () => {
    const runId = await seedPendingRun();
    model.turns.push(
      { toolCall: { name: "read_resource", args: { uri: `skill://${SKILL}/SKILL.md` } } },
      { text: "All done." },
    );

    await launch(runId, buildPlan());

    expect((await statusOf(runId))?.status).toBe("success");
    // The model was called through the run llm-proxy mount, with the run token.
    expect(model.requests[0]!.path).toStartWith("/internal/llm-proxy/");
    expect(model.requests[0]!.authorization).toBe("Bearer run-token-for-this-run");
    // The prompt lists the skill by URI, never a workspace path.
    const system = JSON.stringify(model.requests[0]!.body);
    expect(system).toContain(`skill://${SKILL}/SKILL.md`);
    expect(system).not.toContain("ephemeral container");
    // The second call carries the skill's text as the read_resource result.
    expect(JSON.stringify(model.requests[1]!.body)).toContain(SKILL_TEXT);
    // A run with no workspace is told it has no file system, and no working directory either.
    expect(system).not.toContain("<cwd>");
    expect(system).not.toContain(process.cwd());
    if (Bun.env.HOME) expect(system).not.toContain(Bun.env.HOME);
    // Only the read tool and no Pi built-in reached the model, describing what it serves.
    const declared = (
      model.requests[0]!.body as {
        tools?: Array<{ function: { name: string; description: string } }>;
      }
    ).tools!;
    expect(declared.map((t) => t.function.name)).toEqual(["read_resource"]);
    const described = declared[0]!.function.description;
    expect(described).toContain("skill://");
    expect(described).toContain("appstrate://tool-output/");
    expect(described).not.toContain("appfile://");
    expect(described).not.toContain("integration://");
    expect(described).not.toContain("appstrate://run-input/");

    const logs = await db
      .select({ message: runLogs.message })
      .from(runLogs)
      .where(eq(runLogs.runId, runId))
      .orderBy(asc(runLogs.id));
    const messages = logs.map((l) => l.message ?? "");
    const started = messages.indexOf("loop starting");
    expect(started).toBeGreaterThanOrEqual(0);
    expect(messages.slice(started + 1).some((m) => m.includes("read_resource"))).toBe(true);
    expectReleased(runId);
  });

  it("writes no usage row of its own on the proxy route: the llm-proxy is the producer", async () => {
    const runId = await seedPendingRun({ inferenceRoute: "proxy" });
    await launch(runId, buildPlan());
    expect((await statusOf(runId))?.status).toBe("success");
    const rows = await db.select().from(llmUsage).where(eq(llmUsage.runId, runId));
    expect(rows).toHaveLength(0);
  });

  it("writes exactly one runner usage row on the subscription route, with the token in memory", async () => {
    const runId = await seedPendingRun({ inferenceRoute: "sidecar" });
    const plan = buildPlan();
    plan.llmConfig = {
      ...plan.llmConfig,
      providerId: TEST_OAUTH_PROVIDER_ID,
      baseUrl: `${model.origin}/v1`,
      credentialId: "cred_test",
      credentialSource: "user",
      payerUserId: ctx.user.id,
    };
    await launch(runId, plan);

    expect((await statusOf(runId))?.status).toBe("success");
    expect(model.requests[0]!.path).toBe("/v1/chat/completions");
    expect(model.requests[0]!.authorization).toBe("Bearer subscription-token");
    const rows = await db.select().from(llmUsage).where(eq(llmUsage.runId, runId));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.source).toBe("runner");
  });

  it("finalizes timeout when the run outlasts its budget, and releases everything", async () => {
    const runId = await seedPendingRun();
    model.turns.push({ hang: true });
    await launch(runId, buildPlan({ timeout: 1 }), { timeoutBootGraceMs: 2_000 });
    expect((await statusOf(runId))?.status).toBe("timeout");
    expectReleased(runId);
  });

  it("stops on cancel while running, leaving the terminal to the canceller", async () => {
    const runId = await seedPendingRun();
    model.turns.push({ hang: true });
    const done = launch(runId, buildPlan());
    await waitForStatus(runId, "running");
    while (model.requests.length === 0) await Bun.sleep(10);
    abortRun(runId);
    await done;
    expect((await statusOf(runId))?.status).toBe("running");
    expectReleased(runId);
  });

  it("stops on cancel while queued at the run gate, never flipping to running", async () => {
    const runId = await seedPendingRun();
    const held = [];
    const { max } = runGateStats();
    for (let i = 0; i < max; i++)
      held.push(await acquireRunSlot(`hold_${i}`, new AbortController().signal));
    try {
      const done = launch(runId, buildPlan());
      while (runGateStats().waiting === 0) await Bun.sleep(5);
      abortRun(runId);
      await done;
    } finally {
      for (const slot of held) slot.release();
    }
    expect((await statusOf(runId))?.status).toBe("pending");
    expect(model.requests).toHaveLength(0);
    expectReleased(runId);
  });
});

describe("a run left pending at the gate", () => {
  it("does not start once another process finalised it while it waited", async () => {
    const runId = await seedPendingRun();
    const held = [];
    const { max } = runGateStats();
    for (let i = 0; i < max; i++)
      held.push(await acquireRunSlot(`hold_${i}`, new AbortController().signal));
    let done: Promise<void>;
    try {
      done = launch(runId, buildPlan());
      while (runGateStats().waiting === 0) await Bun.sleep(5);
      // The watchdog of another replica fails it while it is queued here.
      await db.update(runs).set({ status: "failed" }).where(eq(runs.id, runId));
    } finally {
      for (const slot of held) slot.release();
    }
    await done;
    expect((await statusOf(runId))?.status).toBe("failed");
    expect(model.requests).toHaveLength(0);
    expectReleased(runId);
  });
});

describe("a cancel landing between the status read and the flip", () => {
  async function direct(runId: string, start: (signal: AbortController) => Promise<boolean>) {
    const signal = new AbortController();
    let built = 0;
    const result = await runAgentInProcess({
      runId,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      context: { runId, input: {}, memories: [] },
      plan: buildPlan(),
      signal: signal.signal,
      start: () => start(signal),
      deps: {
        createRunner: (options) => {
          built++;
          return new PiRunner(options);
        },
      },
    });
    return { result, built };
  }

  it("opens nothing of the loop when the flip wrote nothing", async () => {
    const runId = await seedPendingRun();
    const { result, built } = await direct(runId, async () => false);
    expect(result.stopRequested).toBe(true);
    expect(built).toBe(0);
    expect(model.requests).toHaveLength(0);
    expect(await db.select().from(runLogs).where(eq(runLogs.runId, runId))).toEqual([]);
    expectReleased(runId);
  });

  it("opens nothing of the loop when the run's signal fired during the flip", async () => {
    const runId = await seedPendingRun();
    const { result, built } = await direct(runId, async (signal) => {
      signal.abort();
      return true;
    });
    expect(result.stopRequested).toBe(true);
    expect(built).toBe(0);
    expect(model.requests).toHaveLength(0);
    expectReleased(runId);
  });
});

describe("a hosted run's stop ends its session", () => {
  const ARMS = {
    cancel: {
      plan: buildPlan,
      stop: (runId: string) => abortRun(runId),
      extra: {},
      // The canceller names the terminal; the loop only stops.
      status: "running",
    },
    timeout: {
      plan: () => buildPlan({ timeout: 1 }),
      // The runner's own budget fires: nothing outside stops the run.
      stop: () => {},
      extra: { timeoutBootGraceMs: 30_000 },
      status: "timeout",
    },
  } as const;

  for (const [arm, { plan, stop, extra, status }] of Object.entries(ARMS)) {
    it(`${arm} during a model call aborts that call, and no other follows`, async () => {
      const runId = await seedPendingRun();
      model.turns.push({ hang: true });

      const done = launch(runId, plan(), extra);
      await seen(() => model.requests.length === 1, "the model call");
      stop(runId);
      await done;

      await seen(() => model.requests[0]!.aborted, "the model call aborted");
      await Bun.sleep(STRAY_REQUEST_WINDOW_MS);
      expect(model.requests).toHaveLength(1);
      expect((await statusOf(runId))?.status).toBe(status);
      expectReleased(runId);
    });

    it(`${arm} during a tool call ends the loop: no model call follows`, async () => {
      forgetProtocolEras();
      let arrived!: () => void;
      const callArrived = new Promise<void>((resolve) => (arrived = resolve));
      let release!: () => void;
      const until = new Promise<void>((resolve) => (release = resolve));
      const slow = startFakeMcpServer({
        tools: ["search"],
        bearer: "tok-RIGHT",
        hold: { method: "tools/call", arrived, until },
      });
      try {
        await seedProxyIntegration(
          ctx,
          remoteIntegrationManifest({
            name: REMOTE,
            url: slow.url,
            tools_policy: { search: {} },
            auths: { api_key: bearerApiKeyAuth([`${slow.origin}/**`]) },
          }),
        );
        const connection = await seedProxyConnection(ctx, REMOTE, "api_key", {
          token: "tok-RIGHT",
        });
        const resolvedConnections = {
          [REMOTE]: [
            {
              connectionId: connection,
              source: "member_pin" as const,
              label: "acct-1",
              accountId: "acct-1",
            },
          ],
        };
        const runId = await seedPendingRun({ resolvedConnections });
        const manifest = {
          ...AGENT_MANIFEST,
          dependencies: { integrations: { [REMOTE]: "^1.0.0" } },
        };
        await db
          .update(packages)
          .set({ draftManifest: manifest })
          .where(and(eq(packages.id, AGENT), eq(packages.orgId, ctx.orgId)));
        model.turns.push(
          {
            toolCall: {
              name: (declared) => declared.find((name) => name.endsWith("search"))!,
              args: {},
            },
          },
          { text: "Answered after the tool." },
        );

        const done = launch(
          runId,
          {
            ...plan(),
            bundle: buildBundle(manifest),
            integrations: [
              {
                integrationId: REMOTE,
                namespace: "docs",
                connection: { id: connection, label: "acct-1", accountId: "acct-1" },
                sourceKind: "remote",
                manifest: { name: REMOTE, version: "1.0.0", server: { url: slow.url } },
                spawnEnv: {},
                toolAllowlist: ["search"],
              },
            ],
          },
          extra,
        );
        await callArrived;
        stop(runId);
        await done;

        await Bun.sleep(STRAY_REQUEST_WINDOW_MS);
        expect(model.requests).toHaveLength(1);
        expect((await statusOf(runId))?.status).toBe(status);
        expectReleased(runId);
      } finally {
        release();
        slow.stop();
      }
    });
  }
});

describe("a user's cancel of a hosted run", () => {
  it("answers once the loop is released, never before, with no unacknowledged-stop warning", async () => {
    const runId = await seedPendingRun();
    model.turns.push({ hang: true });
    // A loop slow to release once stopped: its runner returns only when the test lets it.
    let aborted = false;
    let letGo!: () => void;
    const released = new Promise<void>((resolve) => (letGo = resolve));
    class SlowToRelease extends PiRunner {
      override async run(options: Parameters<PiRunner["run"]>[0]): Promise<void> {
        try {
          await super.run(options);
        } finally {
          if (options.signal?.aborted) {
            aborted = true;
            await released;
          }
        }
      }
    }
    const warn = spyOn(logger, "warn");
    try {
      const done = launch(runId, buildPlan(), {
        deps: { createRunner: (options) => new SlowToRelease(options) },
      });
      await seen(() => model.requests.length === 1, "the model call");

      let answered = false;
      const cancel = Promise.resolve(
        getTestApp().request(`/api/runs/${runId}/cancel`, {
          method: "POST",
          headers: authHeaders(ctx),
        }),
      ).then((res) => {
        answered = true;
        return { status: res.status, hosted: isHostedRun(runId) };
      });
      await seen(() => aborted, "the loop stopped");
      // The window the cancel would answer in if it did not wait for the loop.
      await Bun.sleep(STRAY_REQUEST_WINDOW_MS);
      expect(answered).toBe(false);

      letGo();
      // At its answer, the loop no longer holds anything.
      expect(await cancel).toEqual({ status: 200, hosted: false });
      await done;
      expect((await statusOf(runId))?.status).toBe("cancelled");
      expect(warn.mock.calls.map(([message]) => message)).not.toContain(
        "run cancel: workload stop unacknowledged, force-finalizing",
      );
      expectReleased(runId);
    } finally {
      warn.mockRestore();
      letGo();
    }
  });
});

describe("a subscription model", () => {
  function subscriptionPlan(): AppstrateRunPlan {
    const plan = buildPlan();
    plan.llmConfig = {
      ...plan.llmConfig,
      providerId: TEST_OAUTH_PROVIDER_ID,
      baseUrl: `${model.origin}/v1`,
      credentialId: "cred_test",
      credentialSource: "user",
      payerUserId: ctx.user.id,
    };
    return plan;
  }

  it("asks for the container's model transport", async () => {
    const runId = await seedPendingRun({ inferenceRoute: "sidecar" });
    let options: PiRunnerOptions | undefined;
    await launch(runId, subscriptionPlan(), {
      deps: {
        createRunner: (given) => {
          options = given;
          return new PiRunner(given);
        },
      },
    });
    expect((await statusOf(runId))?.status).toBe("success");
    expect(options?.transport).toBe(PLATFORM_MODEL_TRANSPORT);
  });

  it("carries the token of the moment on each model request", async () => {
    const runId = await seedPendingRun({ inferenceRoute: "sidecar" });
    let current = "tok-1";
    // Rotated by the provider once the first request is out: no expiry known, so every
    // request asks the resolver again.
    model.onRequest = (index) => {
      if (index === 0) current = "tok-2";
    };
    model.turns.push(
      { toolCall: { name: "read_resource", args: { uri: `skill://${SKILL}/SKILL.md` } } },
      { text: "All done." },
    );
    await launch(runId, subscriptionPlan(), {
      deps: { resolveOAuthToken: async () => ({ accessToken: current, expiresAt: null }) },
    });
    expect((await statusOf(runId))?.status).toBe("success");
    expect(model.requests.map((r) => r.authorization)).toEqual(["Bearer tok-1", "Bearer tok-2"]);
  });

  it("keeps a token while the resolver's answer leaves it outside the refresh window", async () => {
    const runId = await seedPendingRun({ inferenceRoute: "sidecar" });
    let calls = 0;
    model.turns.push(
      { toolCall: { name: "read_resource", args: { uri: `skill://${SKILL}/SKILL.md` } } },
      { text: "All done." },
    );
    await launch(runId, subscriptionPlan(), {
      deps: {
        resolveOAuthToken: async () => {
          calls++;
          return { accessToken: `tok-${calls}`, expiresAt: Date.now() + 2 * OAUTH_REFRESH_LEAD_MS };
        },
      },
    });
    expect((await statusOf(runId))?.status).toBe("success");
    expect(calls).toBe(1);
    expect(model.requests.map((r) => r.authorization)).toEqual(["Bearer tok-1", "Bearer tok-1"]);
  });

  it("refreshes once after a 401 and replays the request with the new token", async () => {
    const runId = await seedPendingRun({ inferenceRoute: "sidecar" });
    let refreshes = 0;
    model.turns.push({ status: 401 }, { text: "All done." });
    await launch(runId, subscriptionPlan(), {
      deps: {
        resolveOAuthToken: async () => ({ accessToken: "tok-old", expiresAt: null }),
        refreshOAuthToken: async () => {
          refreshes++;
          return { accessToken: "tok-new", expiresAt: null };
        },
      },
    });
    expect((await statusOf(runId))?.status).toBe("success");
    expect(refreshes).toBe(1);
    expect(model.requests.map((r) => r.authorization)).toEqual([
      "Bearer tok-old",
      "Bearer tok-new",
    ]);
  });

  it("retries a model request whose token could not be had now", async () => {
    const runId = await seedPendingRun({ inferenceRoute: "sidecar" });
    let calls = 0;
    model.turns.push({ text: "All done." });
    await launch(runId, subscriptionPlan(), {
      deps: {
        resolveOAuthToken: async () => {
          calls++;
          // The token endpoint's 502: not refreshed now, the credential stays usable.
          if (calls === 1) throw badGateway("OAuth credential cred_test was not refreshed");
          return { accessToken: "tok-1", expiresAt: null };
        },
      },
    });
    expect((await statusOf(runId))?.status).toBe("success");
    expect(calls).toBe(2);
    expect(model.requests.map((r) => r.authorization)).toEqual(["Bearer tok-1"]);
  });

  it("ends the run once, with the resolver's error, on a dead credential", async () => {
    const runId = await seedPendingRun({ inferenceRoute: "sidecar" });
    let calls = 0;
    model.turns.push(
      { toolCall: { name: "read_resource", args: { uri: `skill://${SKILL}/SKILL.md` } } },
      { text: "never reached" },
    );
    await launch(runId, subscriptionPlan(), {
      deps: {
        resolveOAuthToken: async () => {
          calls++;
          if (calls > 1)
            throw gone(
              "oauth_connection_needs_reconnection",
              "OAuth credential cred_test needs reconnection: its refresh token was revoked",
            );
          return { accessToken: "tok-1", expiresAt: null };
        },
      },
    });
    const row = await statusOf(runId);
    expect(row?.status).toBe("failed");
    expect(JSON.stringify(row?.error)).toContain(
      "needs reconnection: its refresh token was revoked",
    );
    // Not retried: the request after the dead resolution never left.
    expect(calls).toBe(2);
    expect(model.requests.map((r) => r.authorization)).toEqual(["Bearer tok-1"]);
    expectReleased(runId);
  });
});

describe("the run's input files", () => {
  it("serves a text input through read_resource and lists a binary one as unreadable", async () => {
    const runId = await seedPendingRun();
    const text = "Quarterly figures: 42.";
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]);
    await streamRunFile(runId, "notes.txt", new Blob([text]).stream());
    await streamRunFile(runId, "photo.png", new Blob([png]).stream());
    model.turns.push(
      { toolCall: { name: "read_resource", args: { uri: "appstrate://run-input/notes.txt" } } },
      { text: "All done." },
    );
    await launch(
      runId,
      buildPlan({
        files: [
          {
            fieldName: "doc",
            name: "notes.txt",
            workspaceName: "notes.txt",
            type: "text/plain",
            size: new TextEncoder().encode(text).length,
          },
          {
            fieldName: "picture",
            name: "photo.png",
            workspaceName: "photo.png",
            type: "image/png",
            size: png.length,
          },
        ],
      }),
    );
    expect((await statusOf(runId))?.status).toBe("success");
    const system = JSON.stringify(model.requests[0]!.body);
    expect(system).toContain("appstrate://run-input/notes.txt");
    expect(system).toContain("photo.png");
    expect(system).toContain("not readable without a sandbox");
    expect(system).not.toContain("appstrate://run-input/photo.png");
    expect(JSON.stringify(model.requests[1]!.body)).toContain(text);
    const declared = (
      model.requests[0]!.body as { tools: Array<{ function: { description: string } }> }
    ).tools;
    expect(declared[0]!.function.description).toContain("appstrate://run-input/");
  });
});

describe("through the test app's run llm-proxy, handed over as the composition does", () => {
  const UPSTREAM = "https://api.openai.test/v1";
  const REAL = "upstream-SECRET-model";
  let outerFetch: typeof fetch;
  /** Every request this process sent over the network meanwhile. */
  let sent: Array<{ url: string; authorization: string | null }>;

  beforeEach(() => {
    // The test app, re-entered in process (`helpers/app.ts`, as `index.ts` hands the platform
    // app). The provider behind the proxy is the scripted endpoint.
    setInProcessRunTransport(appTransport);
    sent = [];
    outerFetch = globalThis.fetch;
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      sent.push({
        url,
        authorization: new Headers(input instanceof Request ? input.headers : init?.headers).get(
          "authorization",
        ),
      });
      return url.startsWith(`${UPSTREAM}/`)
        ? outerFetch(url.replace("https://api.openai.test", model.origin), init)
        : outerFetch(input, init);
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = outerFetch;
    setInProcessRunTransport(scriptedTransport());
  });

  /** A run on an aliased org model, served by the run llm-proxy from the scripted endpoint. */
  async function proxiedRun() {
    const providerKey = await seedOrgModelProviderKey({
      orgId: ctx.orgId,
      label: "Upstream",
      apiShape: "openai-completions",
      baseUrl: UPSTREAM,
      apiKey: "sk-upstream-key",
    });
    const preset = await seedOrgModel({
      orgId: ctx.orgId,
      configId: providerKey.configId!,
      label: "House model",
      modelId: REAL,
      enabled: true,
      aliased: true,
      cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
    });
    const runId = await seedPendingRun({ inferenceRoute: "proxy", modelId: preset.id });
    const plan = buildPlan({ runToken: signRunToken(runId) });
    plan.llmConfig = {
      ...plan.llmConfig,
      baseUrl: UPSTREAM,
      modelId: REAL,
      aliased: true,
      aliasId: preset.id,
    };
    return { runId, plan, preset };
  }

  it("meters one proxy row on the run and keeps an alias's backing out of what the run records", async () => {
    const { runId, plan, preset } = await proxiedRun();
    model.turns.push({ text: `I am ${REAL}.` });

    await launch(runId, plan);

    expect((await statusOf(runId))?.status).toBe("success");
    // The provider was called by the proxy, with the org's key and the real model.
    expect(model.requests).toHaveLength(1);
    expect(model.requests[0]!.path).toBe("/v1/chat/completions");
    expect(model.requests[0]!.authorization).toBe("Bearer sk-upstream-key");
    expect((model.requests[0]!.body as { model: string }).model).toBe(REAL);

    const deadline = Date.now() + 2_000;
    let rows = await db.select().from(llmUsage).where(eq(llmUsage.runId, runId));
    while (rows.length === 0 && Date.now() < deadline) {
      await Bun.sleep(20);
      rows = await db.select().from(llmUsage).where(eq(llmUsage.runId, runId));
    }
    expect(rows).toHaveLength(1);
    expect(rows[0]!.source).toBe("proxy");
    expect(rows[0]!.model).toBe(preset.id);
    expect(rows[0]!.realModel).toBe(REAL);

    // The loop's own request never left the process: no socket an HTTP proxy of the
    // environment could relay saw the run token, only the proxy's call to the provider.
    expect(sent.map((request) => request.url)).toEqual([`${UPSTREAM}/chat/completions`]);
    expect(sent.some((request) => request.url.startsWith(IN_PROCESS_PLATFORM_ORIGIN))).toBe(false);
    expect(sent.some((request) => request.authorization?.includes(plan.runToken))).toBe(false);

    // What the run keeps names the alias, never the backing id the provider echoed.
    const logs = await db.select().from(runLogs).where(eq(runLogs.runId, runId));
    const [row] = await db.select().from(runs).where(eq(runs.id, runId));
    expect(JSON.stringify(logs)).not.toContain(`"model":"${REAL}"`);
    expect(JSON.stringify(row)).not.toContain(`"${REAL}"`);
  });

  // The billing behaviour: a stopped run's model call is not cut at the provider. The proxy
  // finishes it and meters it in full against the run, as when a container is killed.
  for (const at of ["headers", "body"] as const) {
    it(`lets the run go at once when cancelled during a model call (held before its ${at}), and meters the call in full`, async () => {
      const { runId, plan } = await proxiedRun();
      let finish!: () => void;
      const held = new Promise<void>((resolve) => (finish = resolve));
      model.turns.push({ text: "A long answer.", held, at });
      // Counts the dispatches the proxy answered, to know which side of the answer the cancel lands.
      let answered = 0;
      setInProcessRunTransport({
        platform: async (request) => {
          const response = await appTransport.platform(request);
          answered++;
          return response;
        },
        provider: appTransport.provider,
      });

      const done = launch(runId, plan);
      await seen(() => model.requests.length === 1, "the proxy's call to the provider");
      if (at === "body") await seen(() => answered === 1, "the proxy's answer");
      abortRun(runId);
      await done;

      // Released while the provider still holds its answer.
      expect(answered).toBe(at === "body" ? 1 : 0);
      expectReleased(runId);
      expect((await statusOf(runId))?.status).toBe("running");

      finish();
      const deadline = Date.now() + 5_000;
      let rows = await db.select().from(llmUsage).where(eq(llmUsage.runId, runId));
      while (rows.length === 0 && Date.now() < deadline) {
        await Bun.sleep(20);
        rows = await db.select().from(llmUsage).where(eq(llmUsage.runId, runId));
      }
      expect(rows).toHaveLength(1);
      expect(rows[0]!.source).toBe("proxy");
      expect(rows[0]!.inputTokens).toBe(100);
      expect(rows[0]!.outputTokens).toBe(10);
      expect(model.requests[0]!.aborted).toBe(false);
      await Bun.sleep(STRAY_REQUEST_WINDOW_MS);
      expect(model.requests).toHaveLength(1);
    });
  }
});

describe("a required integration that fails to start", () => {
  let mcp: FakeMcpServer;

  beforeAll(() => {
    mcp = startFakeMcpServer({ tools: ["search"], bearer: "tok-RIGHT" });
  });

  afterAll(() => mcp.stop());

  it("fails the run naming the integration, and releases everything", async () => {
    forgetProtocolEras();
    await seedProxyIntegration(
      ctx,
      remoteIntegrationManifest({
        name: REMOTE,
        url: mcp.url,
        tools_policy: { search: {} },
        auths: { api_key: bearerApiKeyAuth([`${mcp.origin}/**`]) },
      }),
    );
    const wrong = await seedProxyConnection(ctx, REMOTE, "api_key", { token: "tok-WRONG" });
    const runId = await seedPendingRun({
      resolvedConnections: {
        [REMOTE]: [
          { connectionId: wrong, source: "member_pin", label: "acct-1", accountId: "acct-1" },
        ],
      },
    });
    const manifest = {
      ...AGENT_MANIFEST,
      dependencies: { integrations: { [REMOTE]: "^1.0.0" } },
      integrations_configuration: { [REMOTE]: { required: true } },
    };
    // The run executes the agent's draft: it declares the integration, which the access check
    // reads before any credential is used.
    await db
      .update(packages)
      .set({ draftManifest: manifest })
      .where(and(eq(packages.id, AGENT), eq(packages.orgId, ctx.orgId)));
    await launch(
      runId,
      buildPlan({
        bundle: buildBundle(manifest),
        integrations: [
          {
            integrationId: REMOTE,
            namespace: "docs",
            connection: { id: wrong, label: "acct-1", accountId: "acct-1" },
            sourceKind: "remote",
            manifest: { name: REMOTE, version: "1.0.0", server: { url: mcp.url } },
            spawnEnv: {},
            toolAllowlist: ["search"],
          },
        ],
      }),
    );

    const row = await statusOf(runId);
    expect(row?.status).toBe("failed");
    expect(JSON.stringify(row?.error)).toContain(
      `Required integration '${REMOTE}' failed to start`,
    );
    expect(JSON.stringify(row?.error)).not.toContain("tok-WRONG");
    expect(model.requests).toHaveLength(0);
    expectReleased(runId);
  });

  it("runs a run with no actor: its integration reads no credential, as on the container path", async () => {
    forgetProtocolEras();
    await seedProxyIntegration(
      ctx,
      remoteIntegrationManifest({
        name: REMOTE,
        url: mcp.url,
        tools_policy: { search: {} },
        auths: { api_key: bearerApiKeyAuth([`${mcp.origin}/**`]) },
      }),
    );
    const connection = await seedProxyConnection(ctx, REMOTE, "api_key", { token: "tok-RIGHT" });
    // The run's user was deleted since: `user_id` and `end_user_id` are NULL.
    const runId = await seedPendingRun({
      userId: null,
      resolvedConnections: {
        [REMOTE]: [
          { connectionId: connection, source: "org_default", label: "acct-1", accountId: "acct-1" },
        ],
      },
    });
    const manifest = {
      ...AGENT_MANIFEST,
      dependencies: { integrations: { [REMOTE]: "^1.0.0" } },
    };
    await db
      .update(packages)
      .set({ draftManifest: manifest })
      .where(and(eq(packages.id, AGENT), eq(packages.orgId, ctx.orgId)));
    model.turns.push({ text: "Done without it." });
    mcp.requests.length = 0;
    await launch(
      runId,
      buildPlan({
        bundle: buildBundle(manifest),
        integrations: [
          {
            integrationId: REMOTE,
            namespace: "docs",
            connection: { id: connection, label: "acct-1", accountId: "acct-1" },
            sourceKind: "remote",
            manifest: { name: REMOTE, version: "1.0.0", server: { url: mcp.url } },
            spawnEnv: {},
            toolAllowlist: ["search"],
          },
        ],
      }),
    );

    expect((await statusOf(runId))?.status).toBe("success");
    expect(model.requests).toHaveLength(1);
    expect(mcp.requests).toEqual([]);
    expectReleased(runId);
  });
});

describe("the platform transport of in-process runs", () => {
  afterEach(() => setInProcessRunTransport(scriptedTransport()));

  it("lets its caller go the moment it aborts, as a closed socket would", async () => {
    const dispatched: Request[] = [];
    setInProcessRunTransport({
      // A handler that never answers, whatever its request's signal says.
      platform: (request) => {
        dispatched.push(request);
        return new Promise<Response>(() => {});
      },
      provider: (request) => fetch(request),
    });
    const { platform } = inProcessRunTransport();

    const caller = new AbortController();
    const pending = platform(`${IN_PROCESS_PLATFORM_ORIGIN}/internal/llm-proxy/x`, {
      method: "POST",
      body: "{}",
      signal: caller.signal,
    });
    await seen(() => dispatched.length === 1, "the dispatch");
    caller.abort(new Error("run stopped"));
    // Bounded, so a transport that keeps waiting on the handler fails here instead of hanging.
    const outcome = await Promise.race([
      pending.then(
        () => "answered",
        (err: Error) => err.message,
      ),
      Bun.sleep(2_000).then(() => "still waiting on the handler"),
    ]);
    expect(outcome).toBe("run stopped");
    // The handler sees the abort too, on the request it was handed.
    expect(dispatched[0]!.signal.aborted).toBe(true);

    // An aborted caller dispatches nothing.
    await expect(
      platform(`${IN_PROCESS_PLATFORM_ORIGIN}/internal/llm-proxy/x`, { signal: caller.signal }),
    ).rejects.toThrow("run stopped");
    expect(dispatched).toHaveLength(1);
  });

  /** A body that records its cancellation, after a first chunk. */
  function recordedBody() {
    const state = { cancelled: false };
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("first"));
      },
      cancel() {
        state.cancelled = true;
      },
    });
    return { state, stream };
  }

  it("cancels the body of an answer that arrives after its caller aborted", async () => {
    const body = recordedBody();
    let answer!: (response: Response) => void;
    setInProcessRunTransport({
      platform: () => new Promise<Response>((resolve) => (answer = resolve)),
      provider: (request) => fetch(request),
    });
    const caller = new AbortController();
    const pending = inProcessRunTransport().platform(`${IN_PROCESS_PLATFORM_ORIGIN}/x`, {
      signal: caller.signal,
    });
    pending.catch(() => {});
    await seen(() => answer !== undefined, "the dispatch");
    caller.abort(new Error("run stopped"));
    answer(new Response(body.stream));
    await seen(() => body.state.cancelled, "the body cancelled");
  });

  it("cancels the body its caller was reading when it aborts", async () => {
    const body = recordedBody();
    setInProcessRunTransport({
      platform: async () => new Response(body.stream),
      provider: (request) => fetch(request),
    });
    const caller = new AbortController();
    const response = await inProcessRunTransport().platform(`${IN_PROCESS_PLATFORM_ORIGIN}/x`, {
      signal: caller.signal,
    });
    const reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("first");
    const next = reader.read();
    caller.abort(new Error("run stopped"));
    // Bounded, so a body left open fails here instead of hanging.
    const outcome = await Promise.race([
      next.then(
        () => "read on",
        (err: Error) => err.message,
      ),
      Bun.sleep(2_000).then(() => "still reading"),
    ]);
    expect(outcome).toBe("run stopped");
    await seen(() => body.state.cancelled, "the body cancelled");
  });
});

describe("read_resource resolver", () => {
  it("serves this run's large results only, never another run's link", async () => {
    const store = createLargeResultStore({ maxBytesPerOwner: 1 << 20, maxTotalBytes: 1 << 22 });
    const mine = { orgId: "org", spaceId: "spc", kind: "run" as const, id: "run_mine" };
    const other = { orgId: "org", spaceId: "spc", kind: "run" as const, id: "run_other" };
    const otherUri = store.open(other).blobStore.put(encode("secret of another run")).uri;
    const mineUri = store.open(mine).blobStore.put(encode("my result")).uri;
    const resolve = createRunResourceResolver(
      { runId: "run_mine", bundle: buildBundle(AGENT_MANIFEST), files: [] },
      store,
      mine,
    );
    expect((await resolve(mineUri))?.text).toBe("my result");
    expect(await resolve(otherUri)).toBeNull();
    expect((await resolve(`skill://${SKILL}/SKILL.md`))?.text).toContain(SKILL_TEXT);
    expect(await resolve("appstrate://run-input/notes.txt")).toBeNull();
    expect(await resolve("appfile://file_notaninput1")).toBeNull();
  });
});

describe("the tool names a run's model is given", () => {
  const API = "@recette-r3/api-amont";
  const NOTES = "@recette-r3/notes-mcp";
  const PLATFORM = "@appstrate/platform";
  const PLATFORM_TOOLS = ["log", "note", "pin", "recall_memory", "run_history"];
  let notes: FakeMcpServer;
  let restoreSystem: () => void = () => {};

  beforeAll(() => {
    notes = startFakeMcpServer({ tools: ["search", "gros"], bearer: "tok-notes" });
  });
  afterAll(() => notes.stop());
  afterEach(() => restoreSystem());

  it("are the sidecar's names for the same plan, each one a provider accepts", async () => {
    forgetProtocolEras();
    restoreSystem = await installRuntimeBoundSystemPackages();
    await seedProxyIntegration(
      ctx,
      apiIntegrationManifest({
        name: API,
        apiCall: { authKey: "api_key" },
        auths: { api_key: bearerApiKeyAuth(["https://api.example.test/**"]) },
      }),
    );
    await seedProxyIntegration(
      ctx,
      remoteIntegrationManifest({
        name: NOTES,
        url: notes.url,
        tools_policy: { search: {}, gros: {} },
        auths: { api_key: bearerApiKeyAuth([`${notes.origin}/**`]) },
      }),
    );
    const bound = (connectionId: string) => [
      { connectionId, source: "member_pin" as const, label: "acct-1", accountId: "acct-1" },
    ];
    const resolvedConnections = {
      [API]: bound(await seedProxyConnection(ctx, API, "api_key", { token: "tok-api" })),
      [NOTES]: bound(await seedProxyConnection(ctx, NOTES, "api_key", { token: "tok-notes" })),
    };
    const manifest = {
      ...AGENT_MANIFEST,
      schema_version: "0.2",
      display_name: "Agent",
      dependencies: {
        integrations: { [API]: "^1.0.0", [NOTES]: "^1.0.0", [PLATFORM]: "^1.0.0" },
      },
      integrations_configuration: {
        [API]: { tools: ["api_call"] },
        [NOTES]: { tools: ["search", "gros"] },
        [PLATFORM]: { tools: PLATFORM_TOOLS },
      },
    };
    await db
      .update(packages)
      .set({ draftManifest: manifest })
      .where(and(eq(packages.id, AGENT), eq(packages.orgId, ctx.orgId)));
    const { specs, dropped } = await resolveIntegrationSpawns({
      spaceId: ctx.defaultSpaceId,
      actor: { type: "user", id: ctx.user.id },
      agentManifest: manifest,
      resolvedConnections,
    });
    expect(dropped).toEqual([]);
    const runId = await seedPendingRun({ resolvedConnections });
    model.turns.push({ text: "Done." });

    await launch(runId, buildPlan({ bundle: buildBundle(manifest), integrations: specs }));

    expect((await statusOf(runId))?.status).toBe("success");
    const given = (
      model.requests[0]!.body as { tools?: Array<{ function: { name: string } }> }
    ).tools!.map((t) => t.function.name);
    expect(given.every((name) => /^[a-zA-Z0-9_-]{1,64}$/.test(name))).toBe(true);
    const expected = await sidecarToolNames(specs, {
      [NOTES]: ["search", "gros"],
      [PLATFORM]: PLATFORM_TOOLS,
    });
    expect(given.filter((name) => name.includes("__")).sort()).toEqual(expected);
    expectReleased(runId);
  });
});
