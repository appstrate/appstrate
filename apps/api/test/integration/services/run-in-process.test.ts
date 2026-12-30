// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

// @run-tests docker — its last suite runs an agent in a real sandbox.

/**
 * Every run executes its loop in this process (`run-launcher/in-process.ts`). These tests drive
 * `executeAgentInBackground` end to end — a real Pi session, real ingestion, real finalize —
 * against a scripted OpenAI-compatible endpoint served on loopback: no real model is called.
 * A run whose plan holds a local source starts its sandbox through a fake backend
 * (`helpers/fake-sandbox.ts`); under `TEST_DOCKER=1` one runs in a real sandbox
 * (`DockerSandboxBackend`, images from `SIDECAR_IMAGE`, `RUNNER_IMAGE_PI`, `WORKSPACE_INIT_IMAGE`).
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { and, asc, DrizzleQueryError, eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import {
  auditEvents,
  chatSessions,
  files,
  llmUsage,
  packages,
  runs,
  type RunArtifactsSummary,
} from "@appstrate/db/schema";
import {
  OAUTH_REFRESH_LEAD_MS,
  type IntegrationSpawnSpec,
  type ModelApiShape,
} from "@appstrate/core/sidecar-types";
import type { ExecutionContext } from "@appstrate/afps-runtime/types";
import {
  PLATFORM_MODEL_TRANSPORT,
  piSessionId,
  PiRunner,
  type PiRunnerOptions,
} from "@appstrate/runner-pi";
import { createLargeResultStore } from "@appstrate/runner-pi/large-result";
import { forgetProtocolEras } from "@appstrate/mcp-transport/testing";
import {
  executeAgentInBackground,
  type ExecuteAgentInBackgroundInput,
} from "../../../src/services/run-launcher/execute-background.ts";
import { warningStep } from "../../../src/services/state/transcript.ts";
import { readQuotaSetAside } from "../../../src/services/model-providers/quota-set-aside.ts";
import type { AppstrateRunPlan } from "../../../src/services/run-launcher/types.ts";
import {
  runAgentInProcess,
  type InProcessRunDeps,
} from "../../../src/services/run-launcher/in-process.ts";
import { inProcessFetch } from "../../../src/services/run-launcher/run-transport.ts";
import { initSystemModelProviderKeys } from "../../../src/services/model-registry.ts";
import { signRunToken } from "../../../src/lib/run-token.ts";
import { badGateway, gone } from "../../../src/lib/errors.ts";
import { streamRunFile } from "../../../src/services/run-workspace-storage.ts";
import { readStoredFileBytes } from "../../../src/services/files.ts";
import {
  runNetworkName,
  runVolumeName,
} from "../../../src/services/orchestrator/docker-run-resources.ts";
import type { LoadedPackage } from "../../../src/types/index.ts";
import { runFilePublisher } from "../../../src/services/run-loop/run-file-publisher.ts";
import type { SharedSandbox } from "../../../src/services/run-loop/shared-sandbox.ts";
import type { WorkspacePort } from "@appstrate/runner-pi";
import { abortRun, listHostedRuns } from "../../../src/services/run-tracker.ts";
import { acquireRunSeat, runGateStats } from "../../../src/services/run-loop/run-gate.ts";
import {
  createRunResourceResolver,
  describeRunResources,
} from "../../../src/services/run-loop/bundle-resources.ts";
import { fileUri } from "@appstrate/core/file-uri";
import { createFileFromStream } from "../../../src/services/files.ts";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll } from "../../helpers/db.ts";
import { runTranscript } from "../../helpers/transcript.ts";
import {
  authHeaders,
  createTestContext,
  memberContext,
  type TestContext,
} from "../../helpers/auth.ts";
import { logger } from "../../../src/lib/logger.ts";
import * as ingestion from "../../../src/services/run-event-ingestion.ts";
import {
  seedPackage,
  seedAgent,
  seedOrgModel,
  seedOrgModelProviderKey,
  seedOrgModelProviderOAuth,
  seedRun,
} from "../../helpers/seed.ts";
import { registerShapeGateway, seedTestModelProviders } from "../../helpers/model-providers.ts";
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
  localIntegrationManifest,
  httpHeaderDelivery,
  apiIntegrationManifest,
  remoteIntegrationManifest,
} from "../../helpers/integration-manifests.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import { resolveIntegrationSpawns } from "../../helpers/spawn-resolver.ts";
import { startFakeMcpServer, type FakeMcpServer } from "../../helpers/fake-mcp-server.ts";
import { useFakeSandboxBackend, type FakeSandbox } from "../../helpers/fake-sandbox.ts";
import { _resetCacheForTesting as _resetEnvCacheForTesting, getEnv } from "@appstrate/env";
import {
  forwardMeteredResponse,
  type MeteredForwardContext,
} from "../../../src/services/llm-proxy/metering.ts";
import { openaiCompletionsAdapter } from "../../../src/services/llm-proxy/openai.ts";
import { DockerSandboxBackend } from "../../../src/services/orchestrator/docker-sandbox-backend.ts";
import { _setSandboxBackendForTesting } from "../../../src/services/orchestrator/sandbox-backends.ts";
import { launchChildRun } from "../../../src/services/run-tree-launch.ts";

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
  | {
      toolCall: { name: string | ((declared: string[]) => string); args: unknown };
      /** What the usage reports of the prompt (100 otherwise). */
      promptTokens?: number;
    }
  | { hang: true }
  | {
      status: number;
      error?: { message: string; code?: string; type?: string };
      headers?: Record<string, string>;
    };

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
          { error: turn.error ?? { message: `refused (${turn.status})` } },
          { status: turn.status, headers: turn.headers },
        );
      }
      if ("hang" in turn) {
        return new Promise<Response>((resolve) =>
          req.signal.addEventListener("abort", () => resolve(new Response(null, { status: 499 }))),
        );
      }
      const base = { id: "chatcmpl-1", object: "chat.completion.chunk", created: 0, model: "m" };
      const prompt = ("promptTokens" in turn && turn.promptTokens) || 100;
      const usage = { prompt_tokens: prompt, completion_tokens: 10, total_tokens: prompt + 10 };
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

function buildBundle(
  rootManifest: Record<string, unknown>,
  extra: Array<Record<string, unknown> & { name: string }> = [],
): AppstrateRunPlan["bundle"] {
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
  for (const manifest of extra) add(`${manifest.name}@1.0.0`, manifest, {});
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

/** {@link buildPlan} on a member's subscription, called at the scripted endpoint directly. */
function subscriptionPlan(overrides: Partial<AppstrateRunPlan> = {}): AppstrateRunPlan {
  const plan = buildPlan(overrides);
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
    ...extra,
  });
  return run.id;
}

const LONG_LIVED = () => ({ accessToken: "subscription-token", expiresAt: Date.now() + 3_600_000 });

function launch(
  runId: string,
  plan: AppstrateRunPlan,
  extra: {
    timeoutBootGraceMs?: number;
    deps?: InProcessRunDeps;
    launchSteps?: ExecuteAgentInBackgroundInput["launchSteps"];
    sharedSandbox?: ExecuteAgentInBackgroundInput["sharedSandbox"];
    deadlineAt?: number;
  } = {},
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
    payerUserId: null,
    launchChild: launchChildRun,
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
  expect(listHostedRuns()).not.toContain(runId);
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

const network = globalThis.fetch;

/** The providers of the runs' models: the scripted endpoint answers for them. */
const PROVIDERS = /^https:\/\/api\.(anthropic|openai)\.test/;

beforeAll(() => {
  registerTestOAuthProvider();
  restoreEgress = allowLoopbackOAuthEgress();
  model = startModelServer();
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) =>
    network(
      input instanceof Request ? input : String(input).replace(PROVIDERS, model.origin),
      init,
    )) as typeof fetch;
  // The model of `buildPlan`, as the llm-proxy finds it.
  initSystemModelProviderKeys([
    {
      id: "sys-key",
      providerId: "test-apikey",
      baseUrlOverride: "https://api.anthropic.test/v1",
      apiKey: "sk-system",
      models: [{ id: "gpt-test", modelId: "gpt-test" }],
    },
  ]);
});

afterAll(() => {
  globalThis.fetch = network;
  initSystemModelProviderKeys([]);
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

describe("in-process run", () => {
  it("reaches success through real ingestion, reading a skill of its frozen bundle", async () => {
    const runId = await seedPendingRun();
    model.turns.push(
      { toolCall: { name: "read_resource", args: { uri: `skill://${SKILL}/SKILL.md` } } },
      { text: "All done." },
    );

    await launch(runId, buildPlan());

    expect((await statusOf(runId))?.status).toBe("success");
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
    // Only the read tool, publish_file and no Pi built-in reached the model.
    const declared = (
      model.requests[0]!.body as {
        tools?: Array<{
          function: { name: string; description: string; parameters: Record<string, any> };
        }>;
      }
    ).tools!;
    expect(declared.map((t) => t.function.name).sort()).toEqual(["publish_file", "read_resource"]);
    // With no workspace, publish_file takes text only.
    const publish = declared.find((t) => t.function.name === "publish_file")!.function;
    expect(Object.keys(publish.parameters.properties).sort()).toEqual(["content", "name"]);
    const described = declared.find((t) => t.function.name === "read_resource")!.function
      .description;
    expect(described).toContain("skill://");
    expect(described).toContain("appstrate://tool-output/");
    expect(described).not.toContain("appfile://");
    expect(described).not.toContain("integration://");
    // Named whatever the run was launched with: the tools a provider caches do not depend on it.
    expect(described).toContain("appstrate://run-input/");

    // The system prompt travels apart: the one user message is the task, never the instructions.
    const messages = (model.requests[0]!.body as { messages: Array<{ role: string }> }).messages;
    const users = messages.filter((m) => m.role === "user");
    expect(users).toHaveLength(1);
    expect(JSON.stringify(users[0])).not.toContain("## System");
    expect(JSON.stringify(users[0])).toContain("Do the task.");
    // The task states the run's launch instant, read from its row.
    const [row] = await db
      .select({ startedAt: runs.startedAt })
      .from(runs)
      .where(eq(runs.id, runId));
    const launchedAt = row!.startedAt.toISOString().replace(/\.\d{3}Z$/, "Z");
    expect(JSON.stringify(users[0])).toContain(`This run was launched at ${launchedAt} (UTC).`);
    const instructions = messages.filter((m) => m.role === "system");
    expect(JSON.stringify(instructions)).toContain("## System");
    expect(JSON.stringify(instructions)).not.toContain("This run was launched");

    const entries = await runTranscript(runId);
    // The transcript opens on the run's system instructions, then the message that launched it.
    expect(entries[0]).toMatchObject({ kind: "message", role: "system" });
    expect(JSON.stringify(entries[0])).toContain("## System");
    expect(entries[1]).toMatchObject({ kind: "message", role: "user" });
    expect(JSON.stringify(entries[1])).not.toContain("## System");
    expect(JSON.stringify(entries.slice(2))).toContain('"name":"read_resource"');
    expectReleased(runId);
  });

  it("stores a call's arguments and result as the model wrote and read them", async () => {
    const runId = await seedPendingRun();
    const plan = buildPlan();
    const long = `---\nname: house-style\n---\n${"One sentence. ".repeat(1_000)}`;
    plan.bundle.packages.get(`${SKILL}@1.0.0` as never)!.files.set("SKILL.md", encode(long));
    const uri = `skill://${SKILL}/SKILL.md`;
    // An argument the tool has no use for: refused, and in the model's next request all the same.
    const wide = { uri, why: "because ".repeat(1_000) };
    model.turns.push(
      { toolCall: { name: "read_resource", args: wide } },
      { toolCall: { name: "read_resource", args: { uri } } },
      { text: "Done." },
    );

    await launch(runId, plan);

    expect((await statusOf(runId))?.status).toBe("success");
    const parts = (await runTranscript(runId)).flatMap((entry) =>
      entry.kind === "message" ? (entry.parts as Array<Record<string, unknown>>) : [],
    );
    expect(parts.find((part) => part.type === "tool_call")?.arguments).toEqual(wide);
    const text = (content: unknown) =>
      typeof content === "string"
        ? content
        : (content as Array<{ text: string }>).map((block) => block.text).join("\n");
    const stored = parts
      .filter((part) => part.type === "tool_call_response")
      .map((part) => text((part.response as { content: unknown }).content));
    const { messages } = model.requests[2]!.body as {
      messages: Array<{ role: string; content: unknown }>;
    };
    expect(stored).toEqual(
      messages.filter((message) => message.role === "tool").map((message) => text(message.content)),
    );
    expect(stored[1]).toContain("One sentence. ".repeat(500));
  });

  it("gives each run a session of its own to its provider, derived from the run", async () => {
    const sessionIds: Array<string | undefined> = [];
    const deps: InProcessRunDeps = {
      createRunner: (options) => {
        sessionIds.push(options.sessionId);
        return new PiRunner(options);
      },
    };
    const runIds = [await seedPendingRun(), await seedPendingRun()];
    for (const runId of runIds) await launch(runId, buildPlan(), { deps });
    expect(sessionIds).toEqual(runIds.map((runId) => piSessionId(ctx.orgId, runId)));
    expect(new Set(sessionIds).size).toBe(2);
  });

  it("stores the launch's warnings right after the message that launched the run", async () => {
    const runId = await seedPendingRun();
    const launchSteps = [
      warningStep("model_fallback", "first warning", {}),
      warningStep("integration_dropped", "second warning", {}, "info"),
    ];
    await launch(runId, buildPlan(), { launchSteps });
    expect((await statusOf(runId))?.status).toBe("success");

    const entries = await runTranscript(runId);
    expect(entries[0]).toMatchObject({ kind: "message", role: "system" });
    expect(entries[1]).toMatchObject({ kind: "message", role: "user" });
    expect(entries.slice(2, 4)).toEqual(launchSteps);
    // No platform breadcrumb: every step is one the run's reader is told something by.
    expect(entries.filter((entry) => entry.kind === "step" && entry.type === "log")).toEqual([]);
  });

  it("keeps the launch's warnings of a run stopped before its loop started", async () => {
    const runId = await seedPendingRun();
    await db.update(runs).set({ status: "cancelled" }).where(eq(runs.id, runId));
    const launchSteps = [warningStep("model_fallback", "kept", {})];
    await launch(runId, buildPlan(), { launchSteps });
    const entries = await runTranscript(runId);
    expect(entries).toEqual(launchSteps);
  });

  it("stores one runtime_ready step before the first assistant message, with its launch timings", async () => {
    const runId = await seedPendingRun();
    model.turns.push({ text: "done" });
    await launch(runId, buildPlan());

    const entries = await runTranscript(runId);
    const ready = entries.filter((e) => e.kind === "step" && e.type === "runtime_ready");
    expect(ready).toHaveLength(1);
    const data = (ready[0] as { data: Record<string, unknown> }).data;
    expect(data.total_to_ready_ms).toBeGreaterThanOrEqual(0);
    expect(data.tool_sources_ms).toBeGreaterThanOrEqual(0);
    expect(Number(data.total_to_ready_ms)).toBeGreaterThanOrEqual(Number(data.tool_sources_ms));
    const firstAssistant = entries.findIndex((e) => e.kind === "message" && e.role === "assistant");
    expect(entries.indexOf(ready[0]!)).toBeLessThan(firstAssistant);
  });

  /** How each place that may throw is made to. */
  const throwing: Record<
    string,
    (error: Error) => { plan?: Partial<AppstrateRunPlan> } & Parameters<typeof launch>[2]
  > = {
    "before the runner starts": (error) => ({
      deps: {
        createRunner: () => {
          throw error;
        },
      },
    }),
    "in the runner's loop": (error) => ({
      deps: {
        createRunner: (options) =>
          new PiRunner({ ...options, createAgentSession: () => Promise.reject(error) }),
      },
    }),
    "before the executor": (error) => ({
      plan: {
        integrations: [
          {
            integrationId: "@acme/shell",
            namespace: "shell",
            sourceKind: "local",
            manifest: { name: "@acme/shell", version: "1.0.0" },
            spawnEnv: {},
          },
        ],
      },
      sharedSandbox: { join: () => Promise.reject(error) } as unknown as SharedSandbox,
    }),
  };
  for (const [where, throws] of Object.entries(throwing)) {
    it(`says why a query failed, never what it held, ${where}`, async () => {
      const failed = new DrizzleQueryError(
        'insert into "run_transcript"',
        ["a sentence of the reader"],
        new Error("connection reset"),
      );
      const errors = spyOn(logger, "error");
      try {
        for (const [error, message] of [
          [failed, "connection reset"],
          [new Error("no such image"), "no such image"],
        ] as const) {
          const runId = await seedPendingRun();
          const { plan, ...extra } = throws(error);
          await launch(runId, buildPlan(plan), extra);
          expect(await statusOf(runId)).toEqual({ status: "failed", error: message });
          const told = JSON.stringify([errors.mock.calls, await runTranscript(runId)]);
          expect(told).toContain(message);
          expect(told).not.toContain("a sentence of the reader");
          expect(told).not.toContain("run_transcript");
        }
      } finally {
        errors.mockRestore();
      }
    });
  }

  it("tries its end again when the database refused it, and leaves the shared sandbox after it", async () => {
    const runId = await seedPendingRun();
    const { plan } = throwing["before the executor"]!(new Error());
    const steps: string[] = [];
    const { synthesiseFinalize } = ingestion;
    const finalize = spyOn(ingestion, "synthesiseFinalize")
      .mockImplementation(async (...end) => {
        const closed = await synthesiseFinalize(...end);
        steps.push("ended");
        return closed;
      })
      .mockImplementationOnce(() => Promise.reject(new Error("connection reset")));
    try {
      await launch(runId, buildPlan(plan), {
        sharedSandbox: {
          join: async () => () => void steps.push("left"),
        } as unknown as SharedSandbox,
      });
      expect(finalize).toHaveBeenCalledTimes(2);
    } finally {
      finalize.mockRestore();
    }
    expect(steps).toEqual(["ended", "left"]);
    // Its own error, of an instance without a sandbox backend, not the database's.
    expect(await statusOf(runId)).toEqual({
      status: "failed",
      error: expect.stringContaining("SANDBOX_ADAPTER"),
    });
    expectReleased(runId);
  });

  it("leaves the terminal to who stopped it when it throws once stopped", async () => {
    const runId = await seedPendingRun();
    const { plan } = throwing["before the executor"]!(new Error());
    await launch(runId, buildPlan(plan), {
      sharedSandbox: {
        join: () => {
          abortRun(runId);
          return Promise.reject(new Error("no such image"));
        },
      } as unknown as SharedSandbox,
    });
    expect((await statusOf(runId))?.status).toBe("pending");
    expectReleased(runId);
  });

  it("writes exactly one runner usage row on the subscription route, with the token in memory", async () => {
    const runId = await seedPendingRun({ inferenceRoute: "sidecar" });
    await launch(runId, subscriptionPlan());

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

  it("ends timeout all the same when the database first refuses that end", async () => {
    const runId = await seedPendingRun();
    const { synthesiseFinalize } = ingestion;
    const finalize = spyOn(ingestion, "synthesiseFinalize")
      .mockImplementation(synthesiseFinalize)
      .mockImplementationOnce(() => Promise.reject(new Error("connection reset")));
    try {
      await launch(runId, buildPlan(), { deadlineAt: Date.now() });
      expect(finalize).toHaveBeenCalledTimes(2);
    } finally {
      finalize.mockRestore();
    }
    expect(await statusOf(runId)).toEqual({
      status: "timeout",
      error: expect.stringContaining("timed out before it started"),
    });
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
      held.push(await acquireRunSeat(`hold_${i}`, new AbortController().signal));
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
      held.push(await acquireRunSeat(`hold_${i}`, new AbortController().signal));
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
      payerUserId: null,
      launchChild: launchChildRun,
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
    expect(await runTranscript(runId)).toEqual([]);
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
      limits: {},
      stop: (runId: string) => abortRun(runId),
      extra: {},
      // The canceller names the terminal; the loop only stops.
      status: "running",
    },
    timeout: {
      limits: { timeout: 1 },
      // The runner's own budget fires: nothing outside stops the run.
      stop: () => {},
      extra: { timeoutBootGraceMs: 30_000 },
      status: "timeout",
    },
  } as const;

  for (const [arm, { limits, stop, extra, status }] of Object.entries(ARMS)) {
    // On a subscription, which no llm-proxy stands before: the provider sees the abort.
    it(`${arm} during a model call aborts that call, and no other follows`, async () => {
      const runId = await seedPendingRun({ inferenceRoute: "sidecar" });
      model.turns.push({ hang: true });

      const done = launch(runId, subscriptionPlan(limits), extra);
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
            ...buildPlan(limits),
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
        return { status: res.status, hosted: listHostedRuns().includes(runId) };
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
        "run stop: workload stop unacknowledged, force-finalizing",
      );
      expectReleased(runId);
    } finally {
      warn.mockRestore();
      letGo();
    }
  });

  it("refuses a cancel that lands while the run's own finalize waits for proxy metering", async () => {
    const runId = await seedPendingRun();
    model.turns.push({ text: "done" });
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let metering = false;
    let closing = false;
    let aborted = false;
    class ObservedFinalize extends PiRunner {
      override run(options: Parameters<PiRunner["run"]>[0]) {
        options.signal?.addEventListener("abort", () => {
          aborted = true;
        });
        return super.run({
          ...options,
          eventSink: {
            ...options.eventSink,
            finalize: (result) => {
              closing = true;
              return options.eventSink.finalize(result);
            },
          },
        });
      }
    }
    /** What `dispatch` answers, metered a second time by a ledger that `hold` keeps waiting. */
    const metered =
      (dispatch: typeof fetch) =>
      async (...call: Parameters<typeof fetch>) =>
        forwardMeteredResponse(
          await dispatch(...call),
          openaiCompletionsAdapter,
          {
            principal: { kind: "run", orgId: ctx.orgId },
            runId,
            chatSessionId: null,
            presetId: "test",
            resolved: {
              modelId: "gpt-test",
              credentialSource: "system",
            } as unknown as MeteredForwardContext["resolved"],
            started: Date.now(),
            requestId: "req_cancel_race",
          },
          {
            recordUsage: async () => {
              metering = true;
              await hold;
            },
          },
        );
    const done = launch(runId, buildPlan(), {
      deps: {
        createRunner: (options) =>
          new ObservedFinalize({
            ...options,
            modelRequests: { fetch: metered(options.modelRequests!.fetch!) as typeof fetch },
          }),
      },
    });
    try {
      await seen(() => closing && metering, "the runner finalizing with usage still pending");
      const cancel = Promise.resolve(
        getTestApp().request(`/api/runs/${runId}/cancel`, {
          method: "POST",
          headers: authHeaders(ctx),
        }),
      );
      await seen(() => aborted, "the cancellation reaching the run");
      release();
      const response = await cancel;
      await done;

      expect(response.status).toBe(409);
      expect(((await response.json()) as { code: string }).code).toBe("not_cancellable");
      expect((await statusOf(runId))?.status).toBe("success");
      const audit = await db
        .select({ action: auditEvents.action })
        .from(auditEvents)
        .where(and(eq(auditEvents.resourceId, runId), eq(auditEvents.action, "run.cancelled")));
      expect(audit).toHaveLength(0);
    } finally {
      release();
      await done;
    }
  });
});

describe("a subscription model", () => {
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

  it("reads its token through the run's door: its payer's credential is served, another member's is refused", async () => {
    const member = await memberContext(ctx, "member", "builder");
    const own = await seedOrgModelProviderOAuth({ orgId: ctx.orgId, ownerUserId: ctx.user.id });
    const theirs = await seedOrgModelProviderOAuth({
      orgId: ctx.orgId,
      ownerUserId: member.user.id,
    });
    // No resolver injected: the loop's own default, the run's door.
    const door = { deps: { resolveOAuthToken: undefined } };
    const onCredential = (credentialId: string) => {
      const plan = subscriptionPlan();
      plan.llmConfig = { ...plan.llmConfig, credentialId };
      return plan;
    };

    const paid = await seedPendingRun({
      inferenceRoute: "sidecar",
      modelSource: "user",
      payerUserId: ctx.user.id,
      modelCredentialId: own.id,
    });
    model.turns.push({ text: "All done." });
    await launch(paid, onCredential(own.id), door);
    expect((await statusOf(paid))?.status).toBe("success");
    expect(model.requests.map((r) => r.authorization)).toEqual(["Bearer test-access-token"]);

    const refused = await seedPendingRun({
      inferenceRoute: "sidecar",
      modelSource: "user",
      payerUserId: ctx.user.id,
      modelCredentialId: theirs.id,
    });
    await launch(refused, onCredential(theirs.id), door);
    const ended = await statusOf(refused);
    expect(ended?.status).toBe("failed");
    expect(JSON.stringify(ended?.error)).toContain("is another member's");
    // No request carried the other member's token to the provider.
    expect(model.requests).toHaveLength(1);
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

  it("sets its connection aside when the provider's quota is exhausted", async () => {
    const runId = await seedPendingRun({ inferenceRoute: "sidecar" });
    model.turns.push({
      status: 429,
      error: { type: "usage_limit_reached", message: "The usage limit has been reached" },
      headers: { "retry-after": "7200" },
    });
    const { id: credentialId } = await seedOrgModelProviderOAuth({
      orgId: ctx.orgId,
      ownerUserId: ctx.user.id,
      accessToken: LONG_LIVED().accessToken,
    });
    const plan = subscriptionPlan();
    plan.llmConfig = { ...plan.llmConfig, credentialId };
    await launch(runId, plan, {
      deps: { createRunner: (given) => new PiRunner({ ...given, modelRetry: false }) },
    });

    expect((await statusOf(runId))?.status).toBe("failed");
    const { models } = await readQuotaSetAside({ orgId: ctx.orgId, credentialId });
    expect(Object.keys(models)).toEqual([plan.llmConfig.modelId]);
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
            origin: { kind: "field", name: "doc" },
            name: "notes.txt",
            workspaceName: "notes.txt",
            type: "text/plain",
            size: new TextEncoder().encode(text).length,
          },
          {
            origin: { kind: "field", name: "picture" },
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
    expect(system).toContain("no tool reads it without a sandbox");
    expect(system).not.toContain("appstrate://run-input/photo.png");
    expect(JSON.stringify(model.requests[1]!.body)).toContain(text);
    const declared = (
      model.requests[0]!.body as { tools: Array<{ function: { description: string } }> }
    ).tools;
    expect(declared[0]!.function.description).toContain("appstrate://run-input/");
  });
});

describe("a model of the organization, through the llm-proxy", () => {
  const UPSTREAM = "https://api.openai.test/v1";
  const REAL = "upstream-SECRET-model";
  /** A run on an org model, an alias by default, served by the llm-proxy from the scripted endpoint. */
  async function proxiedRun({
    providerId,
    apiShape = "openai-completions",
    baseUrl = UPSTREAM,
    aliased = true,
  }: {
    providerId?: string;
    apiShape?: ModelApiShape;
    baseUrl?: string;
    aliased?: boolean;
  } = {}) {
    const providerKey = await seedOrgModelProviderKey({
      orgId: ctx.orgId,
      label: "Upstream",
      providerId,
      apiShape,
      baseUrl,
      apiKey: "sk-upstream-key",
    });
    const preset = await seedOrgModel({
      orgId: ctx.orgId,
      configId: providerKey.configId!,
      label: "House model",
      modelId: REAL,
      enabled: true,
      aliased,
      cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
    });
    const runId = await seedPendingRun({ inferenceRoute: "proxy", modelId: preset.id });
    const plan = buildPlan();
    plan.llmConfig = {
      ...plan.llmConfig,
      apiShape,
      baseUrl,
      modelId: REAL,
      aliased,
      aliasId: preset.id,
    };
    return { runId, plan, preset, configId: providerKey.configId! };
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

    // What the run keeps names the alias, never the backing id the provider echoed.
    const logs = await runTranscript(runId);
    const [row] = await db.select().from(runs).where(eq(runs.id, runId));
    expect(JSON.stringify(logs)).not.toContain(`"model":"${REAL}"`);
    expect(JSON.stringify(row)).not.toContain(`"${REAL}"`);
  });

  it("succeeds on the organization's next key when the first one's quota is exhausted", async () => {
    // Under an alias, Pi is told nothing of the provider's text.
    const { runId, plan, configId } = await proxiedRun({ aliased: false });
    await seedOrgModelProviderKey({
      orgId: ctx.orgId,
      configId,
      label: "Upstream 2",
      apiShape: "openai-completions",
      baseUrl: UPSTREAM,
      apiKey: "sk-upstream-key-2",
      createdAt: new Date("2099-01-01"),
    });
    // Pi retries no error of this text: the call that meets it must be the one that is answered.
    model.turns.push(
      {
        status: 429,
        error: {
          message: "You exceeded your current quota, please check your plan and billing details.",
          code: "insufficient_quota",
        },
      },
      { text: "done" },
    );

    await launch(runId, plan);

    expect((await statusOf(runId))?.status).toBe("success");
    expect(model.requests.map((request) => request.authorization)).toEqual([
      "Bearer sk-upstream-key",
      "Bearer sk-upstream-key-2",
    ]);
  });

  // Gemini's URL names the model, so the loop requests the backing itself.
  it("keeps an alias's Gemini backing out of what the run records, a failed call included", async () => {
    const gateway = "https://api.example.com/v1beta";
    const scripted = globalThis.fetch;
    registerShapeGateway("test-gateway-google", "google-generative-ai");
    try {
      const { runId, plan, preset } = await proxiedRun({
        providerId: "test-gateway-google",
        apiShape: "google-generative-ai",
        baseUrl: gateway,
      });
      const chunk = (part: unknown, finishReason?: string) =>
        `data: ${JSON.stringify({
          candidates: [{ content: { role: "model", parts: [part] }, finishReason }],
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10 },
          modelVersion: `${REAL}-001`,
        })}\r\n\r\n`;
      const called: string[] = [];
      globalThis.fetch = (async (input: string | URL) => {
        called.push(String(input));
        return called.length === 1
          ? new Response(
              chunk({ text: "Looking." }) +
                chunk({ functionCall: { name: "no_such_tool", args: {} } }, "STOP"),
              { headers: { "content-type": "text/event-stream" } },
            )
          : Response.json(
              { error: { code: 404, message: `models/${REAL} is gone`, status: "NOT_FOUND" } },
              { status: 404 },
            );
      }) as unknown as typeof fetch;

      await launch(runId, plan);

      expect(called).toEqual(
        Array(2).fill(`${gateway}/models/${REAL}:streamGenerateContent?alt=sse`),
      );
      const [row] = await db.select().from(runs).where(eq(runs.id, runId));
      expect(row!.status).toBe("failed");
      expect(row!.error).toContain("status 404");
      const transcript = await runTranscript(runId);
      expect(JSON.stringify(transcript)).toContain(`"model":"${preset.id}"`);
      expect(JSON.stringify([row, transcript])).not.toContain(REAL);
    } finally {
      globalThis.fetch = scripted;
      seedTestModelProviders();
    }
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
      const counted =
        (dispatch: typeof fetch) =>
        async (...call: Parameters<typeof fetch>) => {
          const response = await dispatch(...call);
          answered++;
          return response;
        };

      const done = launch(runId, plan, {
        deps: {
          createRunner: (options) =>
            new PiRunner({
              ...options,
              modelRequests: { fetch: counted(options.modelRequests!.fetch!) as typeof fetch },
            }),
        },
      });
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

  for (const served of [true, false]) {
    it(`answers a server asking for a credential ${served ? "with the connection to make, when the run serves it without one" : "with the authentication to declare, when the integration declares none"}`, async () => {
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
      const runId = await seedPendingRun({});
      const manifest = {
        ...AGENT_MANIFEST,
        dependencies: { integrations: { [REMOTE]: "^1.0.0" } },
        integrations_configuration: { [REMOTE]: { required: true } },
      };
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
              sourceKind: "remote",
              manifest: { name: REMOTE, version: "1.0.0", server: { url: mcp.url } },
              spawnEnv: {},
              toolAllowlist: ["search"],
            },
          ],
          ...(served
            ? {
                servedWithoutConnection: [
                  {
                    integrationId: REMOTE,
                    connect: {
                      field: `integrations.${REMOTE}`,
                      code: "integration_served_without_connection",
                      message: "No connection is in reach.",
                      auth_key: "api_key",
                    },
                    auth: undefined,
                  },
                ],
              }
            : {}),
        }),
      );

      const error = JSON.stringify((await statusOf(runId))?.error);
      expect(error).toContain(`Required integration '${REMOTE}' failed to start`);
      expect(error).toContain("asks for a credential (HTTP 401)");
      if (served) {
        expect(error).toContain("connect an account on this integration to call it");
      } else {
        expect(error).toContain("the integration declares no authentication");
      }
      expect(model.requests).toHaveLength(0);
      expectReleased(runId);
    });
  }

  it("runs a run with no actor: its integration reads no credential", async () => {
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

describe("a dispatch into this process", () => {
  const ADDRESS = "http://platform.invalid/x";

  it("lets its caller go the moment it aborts, as a closed socket would", async () => {
    const dispatched: Request[] = [];
    // A handler that never answers, whatever its request's signal says.
    const send = inProcessFetch((request) => {
      dispatched.push(request);
      return new Promise<Response>(() => {});
    });

    const caller = new AbortController();
    const pending = send(ADDRESS, { method: "POST", body: "{}", signal: caller.signal });
    await seen(() => dispatched.length === 1, "the dispatch");
    caller.abort(new Error("run stopped"));
    // Bounded, so a dispatch that keeps waiting on the handler fails here instead of hanging.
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
    await expect(send(ADDRESS, { signal: caller.signal })).rejects.toThrow("run stopped");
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
    const send = inProcessFetch(() => new Promise<Response>((resolve) => (answer = resolve)));
    const caller = new AbortController();
    const pending = send(ADDRESS, { signal: caller.signal });
    pending.catch(() => {});
    await seen(() => answer !== undefined, "the dispatch");
    caller.abort(new Error("run stopped"));
    answer(new Response(body.stream));
    await seen(() => body.state.cancelled, "the body cancelled");
  });

  it("cancels the body its caller was reading when it aborts", async () => {
    const body = recordedBody();
    const send = inProcessFetch(async () => new Response(body.stream));
    const caller = new AbortController();
    const response = await send(ADDRESS, { signal: caller.signal });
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

describe("describeRunResources", () => {
  it("names the input files of a run without a workspace, whatever they are, and of no other", () => {
    const run = { runId: "run_mine", bundle: buildBundle(AGENT_MANIFEST) };
    const file = (name: string, type: string) => ({
      fileId: `file_${name}`,
      name,
      workspaceName: name,
      type,
      size: 12,
    });
    const described = [[], [file("notes.txt", "text/plain")], [file("photo.png", "image/png")]].map(
      (files) => describeRunResources({ ...run, files: files as never }),
    );
    expect(described[0]).toContain("appstrate://run-input/");
    expect(new Set(described).size).toBe(1);
    expect(describeRunResources(run)).not.toContain("appstrate://run-input/");
  });
});

describe("read_resource, for a run that can launch runs", () => {
  it("serves the results and files of the runs below it, and offers them to no other run", async () => {
    const store = createLargeResultStore({ maxBytesPerOwner: 1 << 20, maxTotalBytes: 1 << 22 });
    const owner = { orgId: "org", spaceId: "spc", kind: "run" as const, id: "run_mine" };
    const plain = { runId: "run_mine", bundle: buildBundle(AGENT_MANIFEST), files: [] };
    const launcher = {
      ...plain,
      readChildResult: async (id: string) => (id === "run_child" ? '{"n":1}' : null),
      readChildFile: async (id: string) => (id === "file_childfile" ? { text: "notes" } : null),
    };
    const uri = "appstrate://run-result/run_child";
    expect((await createRunResourceResolver(launcher, store, owner)(uri))?.text).toBe('{"n":1}');
    const stranger = "appstrate://run-result/run_other";
    expect(await createRunResourceResolver(launcher, store, owner)(stranger)).toBeNull();
    expect(await createRunResourceResolver(plain, store, owner)(uri)).toBeNull();
    expect(describeRunResources(launcher)).toContain("appstrate://run-result/");
    expect(describeRunResources(plain)).not.toContain("run-result");

    const file = "appfile://file_childfile";
    expect((await createRunResourceResolver(launcher, store, owner)(file))?.text).toBe("notes");
    expect(
      await createRunResourceResolver(launcher, store, owner)("appfile://file_strangers"),
    ).toBeNull();
    expect(await createRunResourceResolver(plain, store, owner)(file)).toBeNull();
    expect(describeRunResources(launcher)).toContain("appfile://");
    expect(describeRunResources(plain)).not.toContain("appfile://");
  });
});

describe("a run of a tree", () => {
  const PLATFORM = "@appstrate/platform";
  const CHILD_IS_TOLD = "this run was launched by another run";

  it("is told that its last message is its result, and reads the results and files of the runs it launched", async () => {
    const parent = await seedPendingRun({ status: "running" });
    const runId = await seedPendingRun({ originRunId: parent, rootRunId: parent });
    const childResult = { output: { invoices: 42 } };
    const child = await seedRun({
      packageId: AGENT,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      status: "success",
      originRunId: runId,
      rootRunId: runId,
      result: childResult,
    });
    const { row: file } = await createFileFromStream(
      { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
      child.id,
      { userId: null, endUserId: null },
      null,
      { name: "notes.md", mime: "text/markdown", body: new Blob(["late payers"]).stream() },
    );
    model.turns.push(
      { toolCall: { name: "read_resource", args: { uri: `appstrate://run-result/${child.id}` } } },
      { toolCall: { name: "read_resource", args: { uri: fileUri(file.id) } } },
      { text: "All done." },
    );
    const spec: IntegrationSpawnSpec = {
      integrationId: PLATFORM,
      namespace: "appstrate_platform",
      sourceKind: "none",
      manifest: { name: PLATFORM, version: "1.1.0" },
      toolAllowlist: ["start_run"],
      spawnEnv: {},
    };
    await launch(runId, buildPlan({ integrations: [spec] }), {
      deadlineAt: Date.now() + 39_000,
    });
    expect((await statusOf(runId))?.status).toBe("success");
    const asked = JSON.stringify(model.requests[0]!.body);
    expect(asked).toContain(CHILD_IS_TOLD);
    // Its own timeout is 60 seconds: it is told the time its parent leaves it.
    expect(asked).toMatch(/You have [23]\d seconds to complete this run/);
    expect(asked).toContain("appstrate://run-result/");
    // It launches runs itself: ending its turn is how it waits for them.
    expect(asked).toContain("it is how you wait");
    const lastTold = (request: number) => {
      const { messages } = model.requests[request]!.body as { messages: unknown[] };
      return JSON.stringify(messages.at(-1));
    };
    expect(lastTold(1)).toContain("invoices");
    expect(lastTold(2)).toContain("late payers");
  });

  it("a run launched by a conversation is told that its last message goes there", async () => {
    const sessionId = "chs_launcher";
    await db.insert(chatSessions).values({
      id: sessionId,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
    });
    await launch(await seedPendingRun({ originChatSessionId: sessionId }), buildPlan());
    const asked = JSON.stringify(model.requests[0]!.body);
    expect(asked).toContain("goes to the conversation that launched this run");
    expect(asked).toContain("this run was launched by a conversation");
    expect(asked).not.toContain(CHILD_IS_TOLD);
  });

  it("alone is told any of it", async () => {
    const plain = await seedPendingRun();
    await launch(plain, buildPlan());
    const withOutput = await seedPendingRun();
    const output = { schema: { type: "object", properties: { n: { type: "number" } } } };
    model.turns.push({ toolCall: { name: "output", args: { data: { n: 1 } } } });
    await launch(withOutput, buildPlan({ bundle: buildBundle({ ...AGENT_MANIFEST, output }) }));
    const asked = model.requests.map((request) => JSON.stringify(request.body));
    expect(asked).toHaveLength(2);
    for (const body of asked) {
      expect(body).not.toContain(CHILD_IS_TOLD);
      expect(body).not.toContain("this run was launched by a conversation");
      expect(body).not.toContain("appstrate://run-result/");
      expect(body).not.toContain("refused while a run launched from this run");
      expect(body).not.toContain("it is how you wait");
    }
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

  it("are the plan's namespaced names, each one a provider accepts", async () => {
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
    expect(given.filter((name) => name.includes("__")).sort()).toEqual([
      "appstrate_platform__log",
      "appstrate_platform__note",
      "appstrate_platform__pin",
      "appstrate_platform__recall_memory",
      "appstrate_platform__run_history",
      "recette_r3_api_amont__api_call",
      "recette_r3_notes_mcp__gros",
      "recette_r3_notes_mcp__search",
    ]);
    expectReleased(runId);
  });
});

describe("a run whose plan holds a local source", () => {
  const LOCAL = "@acme/shell";
  let sandbox: FakeSandbox | undefined;

  afterEach(() => sandbox?.close());

  async function launchLocal(options: {
    required: boolean;
    tools?: Parameters<typeof useFakeSandboxBackend>[0];
    timeout?: number;
    timeoutBootGraceMs?: number;
    /** The runner gives the run its workspace, holding these files when the sandbox starts. */
    workspace?: Record<string, string>;
    /** The tool definitions the integration's manifest declares: the model is given them at once. */
    declaredTools?: IntegrationSpawnSpec["declaredTools"];
    /** The tools the agent selects (`exec` alone otherwise). */
    toolAllowlist?: string[];
    /** The model is a subscription's: the runner reports its usage on its terminal result. */
    subscription?: true;
    deps?: InProcessRunDeps;
  }): Promise<{ runId: string; done: Promise<void> }> {
    sandbox = useFakeSandboxBackend(options.tools);
    for (const [path, text] of Object.entries(options.workspace ?? {})) {
      sandbox.workspace.set(path, encode(text));
    }
    const integration = {
      name: LOCAL,
      version: "1.0.0",
      type: "integration",
      source: { kind: "local" },
      ...(options.workspace
        ? {
            _meta: {
              "dev.appstrate/runner": { sized: true },
              "dev.appstrate/workspace": {},
            },
          }
        : {}),
    };
    const manifest = {
      ...AGENT_MANIFEST,
      ...(options.timeout ? { timeout: options.timeout } : {}),
      dependencies: { integrations: { [LOCAL]: "^1.0.0" } },
      integrations_configuration: { [LOCAL]: { required: options.required } },
    };
    await db
      .update(packages)
      .set({ draftManifest: manifest })
      .where(and(eq(packages.id, AGENT), eq(packages.orgId, ctx.orgId)));
    const runId = await seedPendingRun(options.subscription ? { inferenceRoute: "sidecar" } : {});
    const plan = (options.subscription ? subscriptionPlan : buildPlan)({
      bundle: buildBundle(manifest, [integration]),
      ...(options.timeout ? { timeout: options.timeout } : {}),
      integrations: [
        {
          integrationId: LOCAL,
          namespace: "shell",
          sourceKind: "local",
          manifest: { name: LOCAL, version: "1.0.0" },
          spawnEnv: {},
          toolAllowlist: options.toolAllowlist ?? ["exec"],
          ...(options.declaredTools ? { declaredTools: options.declaredTools } : {}),
        },
      ],
    });
    const done = launch(runId, plan, {
      ...(options.timeoutBootGraceMs !== undefined
        ? { timeoutBootGraceMs: options.timeoutBootGraceMs }
        : {}),
      deps: { sandboxHealth: { intervalMs: 20 }, ...options.deps },
    });
    return { runId, done };
  }

  /** The tool results the model was sent with its `index`-th request. */
  const toolMessage = (index: number) =>
    JSON.stringify(
      (model.requests[index]!.body as { messages: Array<{ role: string }> }).messages.filter(
        (message) => message.role === "tool",
      ),
    );

  it("starts one sandbox, calls its tool through the sidecar, and stops it before releasing", async () => {
    model.turns.push({ toolCall: { name: "shell__exec", args: { cmd: "ls" } } }, { text: "done" });
    const { runId, done } = await launchLocal({
      required: true,
      tools: { tools: { [LOCAL]: [{ name: "exec" }] } },
    });
    await done;

    expect((await statusOf(runId))?.status).toBe("success");
    expect(sandbox!.starts.map((start) => start.id)).toEqual([runId]);
    expect(sandbox!.calls).toEqual([{ name: "shell__exec", args: { cmd: "ls" } }]);
    expect(sandbox!.stops).toEqual([runId]);
    expect(sandbox!.running()).toBe(false);
    // Every request but the open health check carried the run's sidecar token.
    expect(
      sandbox!.requests.filter((r) => r.path !== "/health").every((r) => r.token === "valid"),
    ).toBe(true);
    // The token goes to the control URL only: never into the run's log nor its terminal.
    const token = sandbox!.starts[0]!.sidecar.sidecarAuthToken!;
    const logs = await runTranscript(runId);
    expect(JSON.stringify(logs)).not.toContain(token);
    expect(JSON.stringify(await statusOf(runId))).not.toContain(token);
    expectReleased(runId);
  });

  it("shows its results while the model's context has room, across a long loop and a summary", async () => {
    // The tool answers its arguments: 5 000 estimated tokens a call.
    const read = { name: "shell__exec", args: { part: "r".repeat(17_480) } };
    model.turns.push(
      ...Array.from({ length: 22 }, () => ({ toolCall: read })),
      { toolCall: read, promptTokens: 125_000 },
      { text: "Goal: read on." },
      { toolCall: read },
      { text: "done" },
    );
    const { runId, done } = await launchLocal({
      required: true,
      tools: { tools: { [LOCAL]: [{ name: "exec" }] } },
    });
    await done;

    expect((await statusOf(runId))?.status).toBe("success");
    expect(model.requests).toHaveLength(26);
    const notices = (index: number) =>
      toolMessage(index).split("Result too large to show inline").length - 1;
    expect(notices(22)).toBe(0);
    // The context was reported full: its result is kept aside, and Pi summarizes (request 23).
    expect(notices(24)).toBe(1);
    // The read after the summary is shown.
    expect(notices(25)).toBe(1);
  }, 30_000);

  it("delivers the last local call before the run is closed", async () => {
    await seedPackage({
      id: LOCAL,
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: localIntegrationManifest({
        name: LOCAL,
        version: "1.0.0",
        auths: {
          primary: {
            type: "api_key",
            authorizedUris: ["https://api.example.com/**"],
            credentialFields: ["api_key"],
            delivery: httpHeaderDelivery({
              name: "Authorization",
              prefix: "Bearer ",
              field: "api_key",
            }),
          },
        },
        tools_policy: { exec: {} },
      }),
    });
    model.turns.push({ toolCall: { name: "shell__exec", args: { cmd: "ls" } } }, { text: "done" });
    const phases: string[] = [];
    let drained = false;
    const send = async (id: string) => {
      const res = await getTestApp().request("/internal/integration-calls", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + signRunToken(id),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          calls: [
            {
              call_id: Bun.randomUUIDv7(),
              called_at: new Date().toISOString(),
              integration_id: LOCAL,
              connection_id: null,
              method: "POST",
              host: null,
              outcome: "200",
              duration_ms: 4,
            },
          ],
        }),
      });
      phases.push((await statusOf(id))?.status + ":" + String(res.status));
    };
    const { runId, done } = await launchLocal({
      required: true,
      tools: {
        tools: {
          [LOCAL]: [
            {
              name: "exec",
              call: async () => {
                await db
                  .update(runs)
                  .set({
                    resolvedIntegrationVersions: { [LOCAL]: { source: "draft", version: null } },
                  })
                  .where(eq(runs.id, runId));
                await send(runId);
                return { content: [{ type: "text", text: "ok" }] };
              },
            },
          ],
        },
        intercept: async (_req, url) => {
          // The sidecar's drain sends what it holds, once: a later flush finds the queue empty.
          if (url.pathname === "/calls/flush" && !drained) {
            drained = true;
            await send(runId);
          }
          return undefined;
        },
      },
    });
    await done;

    expect(phases).toEqual(["running:204", "running:204"]);
  });

  it("records the selected tools its sandbox does not serve, from the sidecar's report alone, even when no tool is called", async () => {
    model.turns.push({ text: "done" });
    const { runId, done } = await launchLocal({
      required: true,
      toolAllowlist: ["exec", "grep", "glob"],
      tools: {
        tools: { [LOCAL]: [{ name: "exec" }] },
        unavailable: {
          [LOCAL]: [{ name: "glob", reason: "listing_too_large" }],
        },
      },
    });
    await done;

    expect((await statusOf(runId))?.status).toBe("success");
    expect(sandbox!.calls).toEqual([]);
    const [row] = await db.select({ metadata: runs.metadata }).from(runs).where(eq(runs.id, runId));
    expect((row!.metadata as { unavailable_tools?: unknown }).unavailable_tools).toEqual([
      { integration_id: LOCAL, name: "glob", reason: "listing_too_large" },
      { integration_id: LOCAL, name: "grep", reason: "not_listed" },
    ]);
  });

  it("fails at once with the integration's own error when a required one does not start", async () => {
    model.turns.push({ hang: true });
    const { runId, done } = await launchLocal({
      required: true,
      tools: {
        tools: { [LOCAL]: [{ name: "exec" }] },
        state: () => ({ state: "failed", error: "exec: binary not found" }),
      },
    });
    await done;

    const row = await statusOf(runId);
    expect(row?.status).toBe("failed");
    expect(JSON.stringify(row?.error)).toContain(`Required integration '${LOCAL}' failed to start`);
    expect(JSON.stringify(row?.error)).toContain("exec: binary not found");
    expect(sandbox!.stops).toEqual([runId]);
    expectReleased(runId);
  });

  it("answers a tool error and logs a warning when an optional one does not start", async () => {
    model.turns.push({ toolCall: { name: "shell__exec", args: {} } }, { text: "done without it" });
    const { runId, done } = await launchLocal({
      required: false,
      tools: {
        tools: { [LOCAL]: [{ name: "exec" }] },
        state: () => ({ state: "failed", error: "exec: binary not found" }),
      },
    });
    await done;

    expect((await statusOf(runId))?.status).toBe("success");
    expect(sandbox!.calls).toEqual([]);
    // Its tool is not served: the model's call of it is answered as a tool error.
    expect(toolMessage(1)).toContain("Tool shell__exec not found");
    const logs = await runTranscript(runId);
    expect(
      logs.some(
        (entry) =>
          entry.kind === "step" &&
          entry.level === "warn" &&
          JSON.stringify(entry.data).includes("integration_unavailable") &&
          JSON.stringify(entry.data).includes(LOCAL),
      ),
    ).toBe(true);
    expect(sandbox!.stops).toEqual([runId]);
  });

  describe("announced from its manifest, still starting when the model finishes", () => {
    const EXEC_SCHEMA = { type: "object" as const, properties: { cmd: { type: "string" } } };
    const declaredTools = [
      { name: "exec", description: "Run a command", inputSchema: EXEC_SCHEMA },
    ];
    const listed = {
      [LOCAL]: { exec: { description: "Run a command", inputSchema: EXEC_SCHEMA } },
    };
    const STARTS_FOR_MS = 600;

    /** `starting` for {@link STARTS_FOR_MS} from now, then what `after` says. */
    function startingThen(after: { state: "ready" } | { state: "failed"; error: string }) {
      const since = Date.now();
      const seen = { readyAt: 0 };
      return {
        seen,
        state: () => {
          if (Date.now() - since < STARTS_FOR_MS) return { state: "starting" as const };
          if (after.state === "ready") seen.readyAt ||= Date.now();
          return after;
        },
      };
    }

    const completedAt = async (runId: string) =>
      (
        await db.select({ at: runs.completedAt }).from(runs).where(eq(runs.id, runId))
      )[0]?.at?.getTime() ?? 0;

    it("succeeds once the required source is ready, its terminal after the sandbox reported", async () => {
      model.turns.push({ text: "done" });
      const start = startingThen({ state: "ready" });
      const { runId, done } = await launchLocal({
        required: true,
        declaredTools,
        tools: { tools: { [LOCAL]: [{ name: "exec" }] }, definitions: listed, state: start.state },
      });
      await done;

      expect((await statusOf(runId))?.status).toBe("success");
      expect(start.seen.readyAt).toBeGreaterThan(0);
      expect(await completedAt(runId)).toBeGreaterThanOrEqual(start.seen.readyAt);
      expectReleased(runId);
    });

    it("fails with the required-integration error when the source fails to start", async () => {
      model.turns.push({ text: "done" });
      const start = startingThen({ state: "failed", error: "exec: binary not found" });
      const { runId, done } = await launchLocal({
        required: true,
        declaredTools,
        tools: { tools: { [LOCAL]: [{ name: "exec" }] }, definitions: listed, state: start.state },
      });
      await done;

      const row = await statusOf(runId);
      expect(row?.status).toBe("failed");
      expect(JSON.stringify(row?.error)).toContain(
        `Required integration '${LOCAL}' failed to start`,
      );
      expect(JSON.stringify(row?.error)).toContain("exec: binary not found");
      expectReleased(runId);
    });

    it("turns the success of a loop that ended before the source failed into the failure, keeping the usage", async () => {
      model.turns.push({ text: "done" });
      // The source starts until the runner hands its terminal result to the sink: the failure
      // is reported while the host waits for the required source in `finalize`.
      let finalizing = false;
      class Gated extends PiRunner {
        override run(...[ctx]: Parameters<PiRunner["run"]>) {
          return super.run({
            ...ctx,
            eventSink: {
              ...ctx.eventSink,
              finalize: (result) => {
                finalizing = true;
                return ctx.eventSink.finalize(result);
              },
            },
          });
        }
      }
      const { runId, done } = await launchLocal({
        required: true,
        declaredTools,
        subscription: true,
        tools: {
          tools: { [LOCAL]: [{ name: "exec" }] },
          definitions: listed,
          state: () =>
            finalizing
              ? { state: "failed", error: "exec: binary not found" }
              : { state: "starting" },
        },
        deps: { createRunner: (options) => new Gated(options) },
      });
      // Every status the run row shows from the launch on.
      const statuses = new Set<string>();
      let finished = false;
      const watch = (async () => {
        while (!finished) {
          const status = (await statusOf(runId))?.status;
          if (status) statuses.add(status);
          await Bun.sleep(2);
        }
      })();
      await done;
      finished = true;
      await watch;

      const [row] = await db
        .select({ status: runs.status, error: runs.error, usage: runs.tokenUsage })
        .from(runs)
        .where(eq(runs.id, runId));
      expect(finalizing).toBe(true);
      expect(row?.status).toBe("failed");
      expect(statuses.has("success")).toBe(false);
      expect(JSON.stringify(row?.error)).toContain(
        `Required integration '${LOCAL}' failed to start`,
      );
      expect(JSON.stringify(row?.error)).toContain("exec: binary not found");
      // The usage the model calls were metered with stays on the failed run.
      expect(row?.usage).toMatchObject({ input_tokens: 100, output_tokens: 10 });
      expectReleased(runId);
    });

    it("leaves the terminal to the stop when it lands while the host waits for a required source", async () => {
      model.turns.push({ text: "done" });
      let finalizing = false;
      class Gated extends PiRunner {
        override run(...[ctx]: Parameters<PiRunner["run"]>) {
          return super.run({
            ...ctx,
            eventSink: {
              ...ctx.eventSink,
              finalize: (result) => {
                finalizing = true;
                return ctx.eventSink.finalize(result);
              },
            },
          });
        }
      }
      const { runId, done } = await launchLocal({
        required: true,
        declaredTools,
        // The source never leaves `starting` within the readiness window.
        timeoutBootGraceMs: 20_000,
        tools: {
          tools: { [LOCAL]: [{ name: "exec" }] },
          definitions: listed,
          state: () => ({ state: "starting" }),
        },
        deps: { createRunner: (options) => new Gated(options) },
      });
      await seen(() => finalizing, "the runner's finalize");
      abortRun(runId);
      await done;

      // Not the required-integration failure: the stop owns the terminal, as for any loop it ends.
      const row = await statusOf(runId);
      expect(row?.status).not.toBe("failed");
      expect(JSON.stringify(row?.error ?? null)).not.toContain("Required integration");
      expectReleased(runId);
    });

    it("counts for no failure once the run has ended without it", async () => {
      model.turns.push({ text: "done" });
      let over = false;
      class Lingering extends PiRunner {
        override async run(...args: Parameters<PiRunner["run"]>) {
          await super.run(...args);
          // The terminal is written, the teardown is not begun: time to ask the sandbox again.
          over = true;
          await Bun.sleep(600);
        }
      }
      const warn = spyOn(logger, "warn");
      try {
        const { runId, done } = await launchLocal({
          required: false,
          declaredTools,
          tools: {
            tools: { [LOCAL]: [{ name: "exec" }] },
            definitions: listed,
            state: () => (over ? { state: "failed", error: "cut" } : { state: "starting" }),
          },
          deps: { createRunner: (options) => new Lingering(options) },
        });
        await done;
        expect((await statusOf(runId))?.status).toBe("success");
        expect(warn.mock.calls.map(([message]) => message)).not.toContain(
          "integration tool source failed to start",
        );
        expectReleased(runId);
      } finally {
        warn.mockRestore();
      }
    });

    /** A runner that tells when its loop has ended and the run's closing has begun. */
    function closingRunner() {
      let finalizing = false;
      let signal: AbortSignal | undefined;
      class Closing extends PiRunner {
        override run(...[ctx]: Parameters<PiRunner["run"]>) {
          signal = ctx.signal;
          return super.run({
            ...ctx,
            eventSink: {
              ...ctx.eventSink,
              finalize: (result) => {
                finalizing = true;
                return ctx.eventSink.finalize(result);
              },
            },
          });
        }
      }
      return {
        createRunner: (options: PiRunnerOptions) => new Closing(options),
        reached: () => finalizing,
        stopped: () => signal?.aborted === true,
      };
    }

    it("ends cancelled when the stop lands while the optional workspace is still opening at the output sweep", async () => {
      model.turns.push({ text: "done" });
      const closing = closingRunner();
      let releaseStart!: () => void;
      const holdStart = new Promise<void>((resolve) => {
        releaseStart = resolve;
      });
      const { runId, done } = await launchLocal({
        required: false,
        workspace: {},
        declaredTools,
        tools: { tools: { [LOCAL]: [{ name: "exec" }] }, definitions: listed, holdStart },
        deps: { createRunner: closing.createRunner },
      });
      try {
        await seen(closing.reached, "the runner's finalize");
        // The sweep is waiting for the workspace of a sandbox that has not opened.
        await Bun.sleep(75);
        expect((await statusOf(runId))?.status).toBe("running");
        // The cancel answers once the loop has stopped.
        const cancel = Promise.resolve(
          getTestApp().request(`/api/runs/${runId}/cancel`, {
            method: "POST",
            headers: authHeaders(ctx),
          }),
        );
        await seen(closing.stopped, "the stop");
        releaseStart();
        const response = await cancel;
        await done;

        expect(response.status).toBe(200);
        expect((await statusOf(runId))?.status).toBe("cancelled");
      } finally {
        releaseStart();
        await done;
      }
    });

    it("ends timeout when the deadline lands while the optional workspace is still opening at the output sweep", async () => {
      model.turns.push({ text: "done" });
      const closing = closingRunner();
      let releaseStart!: () => void;
      const holdStart = new Promise<void>((resolve) => {
        releaseStart = resolve;
      });
      const { runId, done } = await launchLocal({
        required: false,
        workspace: {},
        timeout: 1,
        timeoutBootGraceMs: 0,
        declaredTools,
        tools: { tools: { [LOCAL]: [{ name: "exec" }] }, definitions: listed, holdStart },
        deps: { createRunner: closing.createRunner },
      });
      try {
        await seen(closing.reached, "the runner's finalize");
        await Bun.sleep(1_200);
        releaseStart();
        await done;

        expect((await statusOf(runId))?.status).toBe("timeout");
      } finally {
        releaseStart();
        await done;
      }
    });

    it("waits for a source still starting when the call is made, within the source's own readiness window", async () => {
      model.turns.push(
        { toolCall: { name: "shell__exec", args: { cmd: "ls" } } },
        { text: "done" },
      );
      let releaseStart!: () => void;
      const holdStart = new Promise<void>((resolve) => {
        releaseStart = resolve;
      });
      let openedAt = 0;
      const { runId, done } = await launchLocal({
        required: true,
        timeoutBootGraceMs: 600,
        declaredTools,
        tools: {
          tools: { [LOCAL]: [{ name: "exec" }] },
          definitions: listed,
          holdStart,
          // Starting for 370 ms after the session opened.
          state: () => (Date.now() - openedAt < 370 ? { state: "starting" } : { state: "ready" }),
        },
      });
      try {
        await seen(() => model.requests.length > 0, "the model's first request");
        // The call has been waiting longer than the readiness window when the sandbox opens.
        await Bun.sleep(430);
        openedAt = Date.now();
        releaseStart();
        await done;

        expect((await statusOf(runId))?.status).toBe("success");
        expect(sandbox!.calls).toHaveLength(1);
      } finally {
        releaseStart();
        await done;
      }
    });

    it("does not publish a file while a required integration is starting", async () => {
      model.turns.push(
        { toolCall: { name: "publish_file", args: { path: "inputs/example.txt" } } },
        { text: "done" },
      );
      const started = Date.now();
      const { runId, done } = await launchLocal({
        required: true,
        workspace: { "inputs/example.txt": "fixture" },
        declaredTools,
        tools: {
          tools: { [LOCAL]: [{ name: "exec" }] },
          definitions: listed,
          state: () =>
            Date.now() - started < 700
              ? { state: "starting" }
              : { state: "failed", error: "binary not found" },
        },
      });
      await done;
      const stored = await db
        .select({ name: files.name })
        .from(files)
        .where(eq(files.runId, runId));
      const published = (await runTranscript(runId)).filter(
        (e) => e.kind === "step" && e.type === "file_published",
      );

      expect((await statusOf(runId))?.status).toBe("failed");
      expect(stored).toHaveLength(0);
      expect(published).toHaveLength(0);
    });

    it("refuses a delayed integration report arriving after the readiness deadline", async () => {
      model.turns.push(
        { toolCall: { name: "shell__exec", args: { cmd: "ls" } } },
        { text: "done" },
      );
      const { runId, done } = await launchLocal({
        required: true,
        timeoutBootGraceMs: 100,
        declaredTools,
        tools: {
          tools: { [LOCAL]: [{ name: "exec" }] },
          definitions: listed,
          intercept: async (_req, url) => {
            if (url.pathname === "/integrations") await Bun.sleep(450);
            return undefined;
          },
        },
      });
      await done;

      expect((await statusOf(runId))?.status).toBe("failed");
      expect(sandbox!.calls).toHaveLength(0);
    });

    it("does not wait for an optional source", async () => {
      model.turns.push({ text: "done" });
      // The source stays `starting` for the whole run: only an optional source lets it end.
      const { runId, done } = await launchLocal({
        required: false,
        declaredTools,
        tools: {
          tools: { [LOCAL]: [{ name: "exec" }] },
          definitions: listed,
          state: () => ({ state: "starting" }),
        },
      });
      await done;

      expect((await statusOf(runId))?.status).toBe("success");
      expectReleased(runId);
    });

    it("records the time its tool sources took to open before the first model request", async () => {
      model.turns.push({ text: "done" });
      const since = Date.now();
      const { runId, done } = await launchLocal({
        required: true,
        tools: {
          tools: { [LOCAL]: [{ name: "exec" }] },
          state: () => (Date.now() - since < 300 ? { state: "starting" } : { state: "ready" }),
        },
      });
      await done;

      const ready = (await runTranscript(runId)).filter(
        (e) => e.kind === "step" && e.type === "runtime_ready",
      ) as Array<{ data: Record<string, number> }>;
      expect(ready).toHaveLength(1);
      // The model's first request waits for the sandbox: the source took its start to open.
      expect(ready[0]!.data.tool_sources_ms).toBeGreaterThanOrEqual(250);
      expect(ready[0]!.data.total_to_ready_ms).toBeGreaterThanOrEqual(
        ready[0]!.data.tool_sources_ms!,
      );
    });
  });

  it("closes the call and stops the sandbox when the run is cancelled during a tool call", async () => {
    let callSignal: AbortSignal | undefined;
    model.turns.push({ toolCall: { name: "shell__exec", args: {} } });
    const { runId, done } = await launchLocal({
      required: true,
      tools: {
        tools: {
          [LOCAL]: [
            {
              name: "exec",
              call: (_args, signal) => {
                callSignal = signal;
                return new Promise(() => {});
              },
            },
          ],
        },
      },
    });
    await seen(() => callSignal !== undefined, "the tool call");
    abortRun(runId);
    await done;

    await seen(() => callSignal!.aborted, "the call's stream closing");
    expect(sandbox!.stops).toEqual([runId]);
    expect(sandbox!.running()).toBe(false);
    expect(model.requests).toHaveLength(1);
    expectReleased(runId);
  });

  it("fails a run whose required sandbox stops mid-run, restarting nothing", async () => {
    model.turns.push({ toolCall: { name: "shell__exec", args: {} } }, { hang: true });
    const { runId, done } = await launchLocal({
      required: true,
      tools: {
        tools: {
          [LOCAL]: [
            {
              name: "exec",
              call: async () => {
                sandbox!.kill();
                return { content: [{ type: "text", text: "partial" }] };
              },
            },
          ],
        },
      },
    });
    await done;

    const row = await statusOf(runId);
    expect(row?.status).toBe("failed");
    expect(JSON.stringify(row?.error)).toContain(`The sandbox of run ${runId} stopped answering`);
    expect(JSON.stringify(row?.error)).not.toContain("failed to start");
    expect(sandbox!.starts).toHaveLength(1);
    expectReleased(runId);
  });

  it("answers a tool error naming the sandbox once an optional one stopped, and the run goes on", async () => {
    model.turns.push(
      { toolCall: { name: "shell__exec", args: { n: 1 } } },
      { toolCall: { name: "shell__exec", args: { n: 2 } } },
      { text: "done without the shell" },
    );
    model.onRequest = (index) => {
      // The sidecar dies between the two calls.
      if (index === 1) sandbox!.kill();
    };
    const { runId, done } = await launchLocal({
      required: false,
      tools: { tools: { [LOCAL]: [{ name: "exec" }] } },
    });
    await done;

    expect((await statusOf(runId))?.status).toBe("success");
    expect(sandbox!.calls).toEqual([{ name: "shell__exec", args: { n: 1 } }]);
    expect(toolMessage(2)).toContain(
      `The sandbox of run ${runId} did not answer the call to 'shell__exec'`,
    );
    expect(sandbox!.starts).toHaveLength(1);
    expectReleased(runId);
  });

  it("publishes a file the model names and the run's outputs from the sandbox's workspace", async () => {
    model.turns.push(
      { toolCall: { name: "publish_file", args: { path: "report.txt" } } },
      { text: "done" },
    );
    const { runId, done } = await launchLocal({
      required: true,
      workspace: { "report.txt": "the report", "outputs/summary.md": "# Summary" },
    });
    await done;

    expect((await statusOf(runId))?.status).toBe("success");
    expect(sandbox!.starts[0]!.workspace).toBe(true);
    // A run with a workspace still reads its documents by URI, and publishes text or a file.
    const declared = (
      model.requests[0]!.body as {
        tools: Array<{ function: { name: string; parameters: Record<string, any> } }>;
      }
    ).tools;
    expect(declared.map((t) => t.function.name)).toContain("read_resource");
    const publish = declared.find((t) => t.function.name === "publish_file")!.function;
    expect(Object.keys(publish.parameters.properties).sort()).toEqual(["content", "name", "path"]);
    expect(toolMessage(1)).toContain("Published report.txt");
    const published = await db
      .select({ name: files.name, size: files.size })
      .from(files)
      .where(eq(files.runId, runId))
      .orderBy(asc(files.name));
    expect(published).toEqual([
      { name: "report.txt", size: "the report".length },
      { name: "summary.md", size: "# Summary".length },
    ]);
    expect(sandbox!.stops).toEqual([runId]);
  });

  it("beats through the outputs sweep, and stops beating only once the sweep has ended", async () => {
    model.turns.push({ text: "done" });
    const order: string[] = [];
    const { runId, done } = await launchLocal({
      required: true,
      workspace: { "outputs/a.md": "a", "outputs/b.md": "b" },
      tools: {
        transferDelayMs: 200,
        intercept: (req, url) => {
          if (req.method === "GET" && url.pathname === "/workspace/file") order.push("read");
          return undefined;
        },
      },
      deps: {
        startHeartbeat: () => {
          order.push("beat");
          return { stop: async () => void order.push("stop") };
        },
      },
    });
    await done;

    expect((await statusOf(runId))?.status).toBe("success");
    // Each file is read to be identified, then to be stored.
    expect(order.filter((step) => step === "read")).toHaveLength(4);
    expect(order.indexOf("stop")).toBeGreaterThan(order.lastIndexOf("read"));
  });

  it("marks the run's artifacts partial when the listing of outputs/ was cut, and walks a directory in it", async () => {
    model.turns.push({ text: "done" });
    const { runId, done } = await launchLocal({
      required: true,
      workspace: { "outputs/sub/deep.md": "deep", "outputs/top.md": "top" },
      tools: { listMaxEntries: 2 },
    });
    await done;

    const [row] = await db
      .select({ status: runs.status, artifacts: runs.artifacts })
      .from(runs)
      .where(eq(runs.id, runId));
    expect(row!.status).toBe("success");
    // The cut listing names `outputs/sub` (a `dir`) and its file, never `top.md`.
    expect(row!.artifacts).toEqual({
      status: "partial",
      published: 1,
      failed: [{ name: "outputs/", code: "listing_truncated" }],
    });
    const published = await db
      .select({ name: files.name })
      .from(files)
      .where(eq(files.runId, runId));
    expect(published).toEqual([{ name: "deep.md" }]);
  });

  it("marks the run's artifacts partial when outputs/ holds a directory the sidecar may not read", async () => {
    model.turns.push({ text: "done" });
    const { runId, done } = await launchLocal({
      required: true,
      workspace: { "outputs/private/x.md": "x", "outputs/top.md": "top" },
      tools: { unreadable: ["outputs/private"] },
    });
    await done;

    const [row] = await db
      .select({ status: runs.status, artifacts: runs.artifacts })
      .from(runs)
      .where(eq(runs.id, runId));
    expect(row!.status).toBe("success");
    expect(row!.artifacts).toEqual({
      status: "partial",
      published: 1,
      failed: [{ name: "outputs/", code: "listing_truncated" }],
    });
    const published = await db
      .select({ name: files.name })
      .from(files)
      .where(eq(files.runId, runId));
    expect(published).toEqual([{ name: "top.md" }]);
  });

  const LISTING_FAILURES: Array<[string, Parameters<typeof launchLocal>[0]]> = [
    [
      "is a symlink",
      {
        required: true,
        workspace: { "notes.md": "n" },
        tools: { special: { outputs: "symlink" } },
      },
    ],
    [
      "is a directory the sidecar may not read",
      { required: true, workspace: { "outputs/a.md": "a" }, tools: { unreadable: ["outputs"] } },
    ],
    [
      "meets a gateway that cannot reach the workspace",
      {
        required: true,
        workspace: { "outputs/a.md": "a" },
        tools: {
          intercept: (_req, url) =>
            url.pathname === "/workspace/list"
              ? Response.json({ error: "backend_error" }, { status: 502 })
              : undefined,
        },
      },
    ],
    [
      "meets a gateway busy past the retry bound",
      {
        required: true,
        workspace: { "outputs/a.md": "a" },
        tools: {
          intercept: (_req, url) =>
            url.pathname === "/workspace/list"
              ? Response.json(
                  { error: "workspace_busy" },
                  { status: 503, headers: { "retry-after": "1" } },
                )
              : undefined,
        },
        deps: { workspaceBusyRetryMs: 200 },
      },
    ],
  ];
  for (const [what, launchOptions] of LISTING_FAILURES) {
    it(`succeeds with partial artifacts, the listing failed, when outputs/ ${what}`, async () => {
      model.turns.push({ text: "done" });
      const { runId, done } = await launchLocal(launchOptions);
      await done;

      const [row] = await db
        .select({ status: runs.status, artifacts: runs.artifacts })
        .from(runs)
        .where(eq(runs.id, runId));
      expect(row!.status).toBe("success");
      expect(row!.artifacts).toEqual({
        status: "partial",
        published: 0,
        failed: [{ name: "outputs/", code: "listing_failed" }],
      });
      expect(await db.select().from(files).where(eq(files.runId, runId))).toEqual([]);
    });
  }

  it("lets a silent tool call run past every client default, up to the run's own limit", async () => {
    // The run's limit is the scaled-down bound here: a call silent for most of it still answers.
    model.turns.push({ toolCall: { name: "shell__exec", args: {} } }, { text: "done" });
    const { runId, done } = await launchLocal({
      required: true,
      timeout: 2,
      // The source's readiness bound: the sidecar's report arrives well within it.
      timeoutBootGraceMs: 500,
      tools: {
        tools: {
          [LOCAL]: [
            {
              name: "exec",
              call: async () => {
                await Bun.sleep(1_200);
                return { content: [{ type: "text", text: "slow answer" }] };
              },
            },
          ],
        },
      },
    });
    await done;

    expect((await statusOf(runId))?.status).toBe("success");
    expect(toolMessage(1)).toContain("slow answer");
  });
});

describe("the outputs sweep's time bound", () => {
  /** A port whose `outputs/` holds `a.md` and `slow.md`; reading `slow.md` waits for its signal. */
  const port = (listing: "answers" | "hangs" | "fails"): WorkspacePort => {
    const untilAborted = (signal?: AbortSignal) =>
      new Promise<never>((_, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    return {
      async list(_path, o) {
        if (listing === "hangs") return untilAborted(o?.signal);
        if (listing === "fails") throw new Error('workspace list of "outputs" failed: refused');
        return {
          entries: [
            { path: "outputs/a.md", type: "file", size: 1 },
            { path: "outputs/slow.md", type: "file", size: 1 },
          ],
          truncated: false,
        };
      },
      async read(path, o) {
        if (path === "outputs/slow.md") return untilAborted(o?.signal);
        return new Response("a").body!;
      },
      async write() {
        throw new Error("not written by a sweep");
      },
      async stat() {
        throw new Error("not looked up by a sweep");
      },
    };
  };

  it("keeps what it published and says partial when the bound cuts a read", async () => {
    const run = await seedPendingRun({ status: "running" });
    const publisher = runFilePublisher(
      { id: run, orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
      new AbortController().signal,
      port("answers"),
    );
    const summary = await publisher.sweep!(() => {}, 300);

    expect(summary?.status).toBe("partial");
    expect(summary?.published).toBe(1);
    expect(summary?.failed.map((f) => f.name)).toEqual(["slow.md"]);
    const published = await db.select({ name: files.name }).from(files).where(eq(files.runId, run));
    expect(published).toEqual([{ name: "a.md" }]);
  });

  it("says partial, the listing failed, when outputs/ could not be listed, and nothing when the run's signal ends the sweep", async () => {
    const run = await seedPendingRun({ status: "running" });
    const publisherOf = (p: WorkspacePort, signal: AbortSignal) =>
      runFilePublisher({ id: run, orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, signal, p);

    expect(await publisherOf(port("fails"), new AbortController().signal).sweep!(() => {})).toEqual(
      {
        status: "partial",
        published: 0,
        failed: [{ name: "outputs/", code: "listing_failed" }],
      },
    );
    const cancelled = new AbortController();
    const sweeping = publisherOf(port("hangs"), cancelled.signal).sweep!(() => {});
    cancelled.abort(new Error("cancelled"));
    expect(await sweeping).toBeNull();
  });

  it("says partial, the listing cut, when the bound passes before outputs/ is listed", async () => {
    const run = await seedPendingRun({ status: "running" });
    const publisher = runFilePublisher(
      { id: run, orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
      new AbortController().signal,
      port("hangs"),
    );

    expect(await publisher.sweep!(() => {}, 100)).toEqual({
      status: "partial",
      published: 0,
      failed: [{ name: "outputs/", code: "listing_truncated" }],
    });
  });
});

describe("the publish_file uploader's signals", () => {
  /** A port holding `report.md`, whose read waits for its signal; `reading` settles once it began. */
  const hangingPort = () => {
    const reading = Promise.withResolvers<void>();
    const port: WorkspacePort = {
      async list() {
        throw new Error("not listed by an upload");
      },
      stat: async () => ({ path: "report.md", type: "file", size: 1 }),
      read: (_path, o) =>
        new Promise<never>((_, reject) => {
          reading.resolve();
          if (o?.signal?.aborted) return reject(o.signal.reason);
          o?.signal?.addEventListener("abort", () => reject(o.signal!.reason), { once: true });
        }),
      async write() {
        throw new Error("not written by an upload");
      },
    };
    return { port, reading: reading.promise };
  };
  let run: string;

  beforeEach(async () => {
    run = await seedPendingRun({ status: "running" });
  });

  const publisherOf = (port: WorkspacePort, signal: AbortSignal) =>
    runFilePublisher({ id: run, orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, signal, port)
      .uploader.path!;
  const stored = () => db.select({ name: files.name }).from(files).where(eq(files.runId, run));

  it("stops the read when the tool call is aborted, and stores nothing", async () => {
    const { port, reading } = hangingPort();
    const call = new AbortController();
    const uploading = publisherOf(port, new AbortController().signal)(
      "report.md",
      undefined,
      call.signal,
    );
    await reading;
    call.abort(new Error("session stopped"));

    await expect(uploading).rejects.toThrow("session stopped");
    expect(await stored()).toEqual([]);
  });

  it("stops the read when the run's own signal aborts, whatever the call's", async () => {
    const { port, reading } = hangingPort();
    const cancelled = new AbortController();
    const uploading = publisherOf(port, cancelled.signal)("report.md");
    await reading;
    cancelled.abort(new Error("run cancelled"));

    await expect(uploading).rejects.toThrow("run cancelled");
    expect(await stored()).toEqual([]);
  });

  it("stores nothing for a call aborted once the file was read", async () => {
    const call = new AbortController();
    const port: WorkspacePort = {
      ...hangingPort().port,
      async read() {
        call.abort(new Error("session stopped"));
        return new Response("a").body!;
      },
    };

    await expect(
      publisherOf(port, new AbortController().signal)("report.md", undefined, call.signal),
    ).rejects.toThrow("session stopped");
    expect(await stored()).toEqual([]);
  });
});

describe("the publish_file uploader without a workspace", () => {
  let run: string;

  beforeEach(async () => {
    run = await seedPendingRun({ status: "running" });
  });

  const uploader = () =>
    runFilePublisher(
      { id: run, orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
      new AbortController().signal,
      null,
    );

  it("takes text only and sweeps nothing", () => {
    const publisher = uploader();
    expect(publisher.uploader.path).toBeUndefined();
    expect(publisher.sweep).toBeNull();
  });

  it("stores the text as an agent output of the run, typed from its name, and audits it", async () => {
    const doc = await uploader().uploader.content("# Ventes\n", "rapport-ventes.md");
    expect(doc).toMatchObject({ name: "rapport-ventes.md", size: 9 });
    expect(doc.uri).toBe(`appfile://${doc.id}`);
    const [row] = await db
      .select({ purpose: files.purpose, mime: files.mime, runId: files.runId })
      .from(files)
      .where(eq(files.id, doc.id));
    expect(row).toEqual({ purpose: "agent_output", mime: "text/markdown", runId: run });
    const audited = await db
      .select({ action: auditEvents.action })
      .from(auditEvents)
      .where(eq(auditEvents.resourceId, doc.id));
    expect(audited).toContainEqual({ action: "file.published" });
  });

  it("stores two files for one name published twice", async () => {
    const { uploader: up } = uploader();
    const first = await up.content("v1", "notes.txt");
    const second = await up.content("v2", "notes.txt");
    expect(second.id).not.toBe(first.id);
    const stored = await db.select({ name: files.name }).from(files).where(eq(files.runId, run));
    expect(stored).toEqual([{ name: "notes.txt" }, { name: "notes.txt" }]);
  });

  it("refuses a run that is no longer running", async () => {
    await db.update(runs).set({ status: "success" }).where(eq(runs.id, run));
    await expect(uploader().uploader.content("x", "a.txt")).rejects.toThrow("not running");
  });
});

describe.skipIf(process.env.TEST_DOCKER !== "1")("a run in a real sandbox (Docker)", () => {
  const SANDBOX_ID = "@appstrate/sandbox";
  let restoreSystem: () => void;
  // The sidecar fetches its integration bundles from the platform: the test app, served on a
  // port of its own that the sandbox reaches as the host (`PORT`, `resolveDockerPlatformApiUrl`).
  let platform: ReturnType<typeof Bun.serve>;
  const previousPort = process.env.PORT;

  beforeAll(() => {
    platform = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: getTestApp().fetch });
    process.env.PORT = String(platform.port);
    _resetEnvCacheForTesting();
  });

  afterAll(() => {
    platform.stop(true);
    if (previousPort === undefined) delete process.env.PORT;
    else process.env.PORT = previousPort;
    _resetEnvCacheForTesting();
  });

  beforeEach(async () => {
    restoreSystem = await installRuntimeBoundSystemPackages();
  });

  // `initialize()` starts the backend's periodic expiry pass: no timer outlives a test.
  let backend: DockerSandboxBackend | undefined;
  afterEach(async () => {
    _setSandboxBackendForTesting(undefined);
    await backend?.shutdown();
    backend = undefined;
    restoreSystem();
  });

  /** The ids `docker <args>` prints, one per line (a read-only query of the engine). */
  const dockerIds = async (...args: string[]) =>
    (await Bun.$`docker ${args}`.quiet().text()).split("\n").filter(Boolean);

  it("places its input file, runs the image's tools, publishes what the runner writes, and leaves nothing behind", async () => {
    const real = new DockerSandboxBackend();
    backend = real;
    await real.initialize();
    const started: Array<Parameters<typeof real.startSandbox>[0]> = [];
    const stopped: string[] = [];
    const start = real.startSandbox.bind(real);
    const stop = real.stopSandbox.bind(real);
    real.startSandbox = (spec) => {
      started.push(spec);
      return start(spec);
    };
    real.stopSandbox = (id) => {
      stopped.push(id);
      return stop(id);
    };
    _setSandboxBackendForTesting(real);

    const manifest = {
      ...AGENT_MANIFEST,
      dependencies: { integrations: { [SANDBOX_ID]: "^1.0.0" } },
      integrations_configuration: { [SANDBOX_ID]: { required: true, tools: ["bash"] } },
    };
    await db
      .update(packages)
      .set({ draftManifest: manifest })
      .where(and(eq(packages.id, AGENT), eq(packages.orgId, ctx.orgId)));
    const { specs, dropped } = await resolveIntegrationSpawns({
      spaceId: ctx.defaultSpaceId,
      actor: { type: "user", id: ctx.user.id },
      agentManifest: manifest,
      resolvedConnections: {},
      integrationVersions: { [SANDBOX_ID]: { version: null, source: "system" } },
    });
    expect(dropped).toEqual([]);
    expect(specs.map((spec) => spec.sized)).toEqual([true]);
    const [sandboxRow] = await db
      .select({ manifest: packages.draftManifest })
      .from(packages)
      .where(eq(packages.id, SANDBOX_ID));

    const bash = (command: string) => ({
      toolCall: {
        name: (declared: string[]) => declared.find((n) => n.endsWith("__bash"))!,
        args: { command },
      },
    });
    // An input file of several chunks: the platform streams it into the workspace, unsized.
    const input = new Uint8Array(300 * 1024).map((_, i) => (i * 7) % 256);
    const inputSha = new Bun.CryptoHasher("sha256").update(input).digest("hex");
    // What the runner writes: every byte value, a thousand times over.
    const output = new Uint8Array(256 * 1000).map((_, i) => i % 256);
    // Each marker is computed by the shell, so it never appears in the command the model sent.
    model.turns.push(
      bash("sha256sum files/dataset.bin"),
      bash('python3 -c "import pandas" && echo pandas-$((40+2))'),
      bash("curl -sS -o /dev/null -I -w 'curl-%{http_code}' https://example.com"),
      bash(
        "mkdir -p outputs && python3 -c 'import sys; sys.stdout.buffer.write(bytes(range(256)) * 1000)' > outputs/table.bin && echo wr$((1))tten",
      ),
      { text: "done" },
    );
    const integrationVersions = { [SANDBOX_ID]: { version: null, source: "system" as const } };
    const runId = await seedPendingRun({ resolvedIntegrationVersions: integrationVersions });
    await streamRunFile(runId, "dataset.bin", new Blob([input]).stream());
    const plan = buildPlan({
      runToken: signRunToken(runId),
      bundle: buildBundle(manifest, [
        sandboxRow!.manifest as Record<string, unknown> & { name: string },
      ]),
      integrations: specs,
      files: [
        {
          origin: { kind: "field", name: "dataset" },
          name: "dataset.bin",
          workspaceName: "dataset.bin",
          type: "application/octet-stream",
          size: input.byteLength,
        },
      ],
    });
    await launch(runId, plan);

    expect((await statusOf(runId))?.status).toBe("success");
    const results = JSON.stringify(model.requests.at(-1)!.body);
    // (a) The runner reads the input's exact bytes.
    expect(results).toContain(`${inputSha}  files/dataset.bin`);
    // (c) The tools the prompt declares are in the image, and the proxy reaches the web.
    expect(results).toContain("pandas-42");
    expect(results).toMatch(/curl-[23]\d\d/);
    expect(results).toContain("wr1tten");
    // The run's size reaches the sized runner.
    expect(started.map((spec) => [spec.id, spec.workspace, spec.resources])).toEqual([
      [runId, true, plan.resources.workload],
    ]);
    // (b) What the runner wrote is read back through the gateway and published, byte for byte.
    const [file] = await db
      .select({ name: files.name, size: files.size, storageKey: files.storageKey })
      .from(files)
      .where(eq(files.runId, runId));
    expect({ name: file?.name, size: file?.size }).toEqual({
      name: "table.bin",
      size: output.byteLength,
    });
    expect(await readStoredFileBytes(file!)).toEqual(output);
    expect(stopped).toEqual([runId]);
    expectReleased(runId);
    // (d) Nothing of the sandbox is left on the engine.
    expect(await dockerIds("ps", "-aq", "--filter", `label=appstrate.run=${runId}`)).toEqual([]);
    expect(
      (await dockerIds("network", "ls", "--format", "{{.Name}}")).filter(
        (name) => name === runNetworkName(runId),
      ),
    ).toEqual([]);
    expect(
      (await dockerIds("volume", "ls", "--format", "{{.Name}}")).filter(
        (name) => name === runVolumeName(runId),
      ),
    ).toEqual([]);
  }, 180_000);

  /** Runs an agent whose one tool call is the sandbox's `bash` with `command`; its run id. */
  async function runBash(command: string): Promise<string> {
    const real = new DockerSandboxBackend();
    backend = real;
    await real.initialize();
    _setSandboxBackendForTesting(real);
    const manifest = {
      ...AGENT_MANIFEST,
      dependencies: { integrations: { [SANDBOX_ID]: "^1.0.0" } },
      integrations_configuration: { [SANDBOX_ID]: { required: true, tools: ["bash"] } },
    };
    await db
      .update(packages)
      .set({ draftManifest: manifest })
      .where(and(eq(packages.id, AGENT), eq(packages.orgId, ctx.orgId)));
    const integrationVersions = { [SANDBOX_ID]: { version: null, source: "system" as const } };
    const { specs } = await resolveIntegrationSpawns({
      spaceId: ctx.defaultSpaceId,
      actor: { type: "user", id: ctx.user.id },
      agentManifest: manifest,
      resolvedConnections: {},
      integrationVersions,
    });
    const [sandboxRow] = await db
      .select({ manifest: packages.draftManifest })
      .from(packages)
      .where(eq(packages.id, SANDBOX_ID));
    model.turns.push(
      {
        toolCall: {
          name: (declared: string[]) => declared.find((n) => n.endsWith("__bash"))!,
          args: { command },
        },
      },
      { text: "done" },
    );
    const runId = await seedPendingRun({ resolvedIntegrationVersions: integrationVersions });
    await launch(
      runId,
      buildPlan({
        runToken: signRunToken(runId),
        bundle: buildBundle(manifest, [
          sandboxRow!.manifest as Record<string, unknown> & { name: string },
        ]),
        integrations: specs,
      }),
    );
    return runId;
  }

  it("reports what outputs/ held beyond its files: a directory, more files than the cap, a name with a backslash", async () => {
    const cap = getEnv().RUN_MAX_FILES;
    const runId = await runBash(
      [
        "mkdir -p outputs/nested/deeper",
        "echo inner > outputs/nested/deeper/inner.txt",
        "printf back > 'outputs/back\\slash.txt'",
        `for i in $(seq 1 ${cap + 5}); do echo $i > outputs/n$i.txt; done`,
        "echo w$((1))rote",
      ].join(" && "),
    );

    expect(JSON.stringify(model.requests.at(-1)!.body)).toContain("w1rote");
    const [row] = await db
      .select({ status: runs.status, artifacts: runs.artifacts })
      .from(runs)
      .where(eq(runs.id, runId));
    const published = await db
      .select({ name: files.name })
      .from(files)
      .where(eq(files.runId, runId));
    expect(row!.status).toBe("success");
    const summary = row!.artifacts as RunArtifactsSummary;
    expect(summary.status).toBe("partial");
    expect(summary.published).toBe(cap);
    expect(published.length).toBe(cap);
    // No file is published under a name holding a backslash or a path separator.
    expect(published.filter((f) => f.name.includes("\\"))).toEqual([]);
    // The backslash name is refused as unsafe; the nested file and the numbered ones are the
    // run's `cap + 6` files, the six past the cap each a `file_limit`.
    expect(summary.failed.filter((f) => f.code === "unsafe_name")).toEqual([
      { name: "outputs/", code: "unsafe_name" },
    ]);
    expect(summary.failed.filter((f) => f.code === "file_limit").length).toBe(6);
    // The directories are walked, never taken for files: neither is published nor reported.
    const named = [...published.map((f) => f.name), ...summary.failed.map((f) => f.name)];
    expect(named.filter((name) => /(^|\/)(nested|deeper)$/.test(name))).toEqual([]);
    expect(named.filter((name) => name.endsWith("inner.txt")).length).toBe(1);
    expectReleased(runId);
    expect(await dockerIds("ps", "-aq", "--filter", `label=appstrate.run=${runId}`)).toEqual([]);
  }, 240_000);

  it("succeeds with partial artifacts, the listing failed, when outputs/ is a symlink", async () => {
    const runId = await runBash(
      "mkdir -p elsewhere && echo x > elsewhere/a.txt && ln -s elsewhere outputs && echo l$((1))nked",
    );

    expect(JSON.stringify(model.requests.at(-1)!.body)).toContain("l1nked");
    const [row] = await db
      .select({ status: runs.status, artifacts: runs.artifacts })
      .from(runs)
      .where(eq(runs.id, runId));
    expect(row!.status).toBe("success");
    expect(row!.artifacts).toEqual({
      status: "partial",
      published: 0,
      failed: [{ name: "outputs/", code: "listing_failed" }],
    });
    expect(await db.select().from(files).where(eq(files.runId, runId))).toEqual([]);
    expectReleased(runId);
    expect(await dockerIds("ps", "-aq", "--filter", `label=appstrate.run=${runId}`)).toEqual([]);
  }, 240_000);
});
