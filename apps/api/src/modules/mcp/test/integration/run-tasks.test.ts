// SPDX-License-Identifier: Apache-2.0

/**
 * `start_run` as an MCP task (`io.modelcontextprotocol/tasks`), over the real app. A task is a
 * run: its handle is polled to the result the call itself would have returned, and reading or
 * cancelling it is reading or cancelling the run, for the same callers.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { and, eq } from "drizzle-orm";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { TasksClientExtension } from "@modelcontextprotocol/client/ext/tasks";
import { transcriptStep } from "@appstrate/afps-runtime/events";
import { parseMcpPost, serveDualEraPost } from "@appstrate/mcp-transport";
import { modernMcpRequestInit, MODERN_PROTOCOL_VERSION } from "@appstrate/mcp-transport/testing";
import { PLATFORM_INTEGRATION_ID } from "@appstrate/core/integration";
import { START_RUN_HOW_TO_ANSWER } from "@appstrate/core/start-run-client";
import { auditEvents, runs } from "@appstrate/db/schema";
import { getTestApp } from "../../../../../test/helpers/app.ts";
import { db, truncateAll } from "../../../../../test/helpers/db.ts";
import { flushRedis } from "../../../../../test/helpers/redis.ts";
import {
  createTestContext,
  memberContext,
  memberHolding,
  orgOnlyHeaders,
  type TestContext,
} from "../../../../../test/helpers/auth.ts";
import {
  inSpace,
  mcpHeaders,
  mcpPath,
  mcpRpc,
  registerMcpClient,
  type JsonRpcEnvelope,
} from "../../../../../test/helpers/mcp.ts";
import { registerTestPlatformApp } from "../../../../../test/helpers/platform-app.ts";
import {
  inlineAgentManifest,
  seedConnectionTestIntegration,
  waitForRunPipelineSettled,
} from "../../../../../test/helpers/run-connection-fixtures.ts";
import {
  runEnded,
  scriptModel,
  seedScriptedModel,
} from "../../../../../test/helpers/scripted-model.ts";
import { seedTurn } from "../../../../../test/helpers/conversation-fixtures.ts";
import {
  seedAgent,
  seedApiKey,
  seedPublishedVersion,
  seedRun,
  seedSpace,
  seedSpaceMember,
} from "../../../../../test/helpers/seed.ts";
import { installRuntimeBoundSystemPackages } from "../../../../../test/helpers/runtime-bound-system-packages.ts";
import { appendTranscriptEntry } from "../../../../services/state/transcript.ts";
import { logger } from "../../../../lib/logger.ts";
import { drainAudits } from "../../../../services/audit.ts";
import { openingAnswer } from "../../../../services/run-question.ts";
import { activatePackage } from "../../../../services/space-packages.ts";
import {
  inProcessRunTransport,
  setInProcessRunTransport,
} from "../../../../services/run-launcher/run-transport.ts";
import { resetOidcGuardsLimiters } from "../../../oidc/auth/guards.ts";
import { buildRunTaskStore } from "../../run-tasks.ts";
import type { McpSurface, McpToolContext } from "../../tools.ts";

const app = getTestApp();
await registerTestPlatformApp();
const legacy = mcpRpc(app);

const TASKS = "io.modelcontextprotocol/tasks";
const NOT_FOUND = { code: -32602, message: "Task not found" };

type Headers_ = Record<string, string>;
type Result = Record<string, unknown>;

/** A 2026-07-28 request, declaring the Tasks extension unless told otherwise. */
async function send(
  headers: Headers_,
  method: string,
  params: Record<string, unknown> = {},
  declares = true,
): Promise<{ response: Response; envelope: JsonRpcEnvelope }> {
  const init = modernMcpRequestInit(method, params, {
    clientCapabilities: declares ? { extensions: { [TASKS]: {} } } : {},
  });
  const response = await app.request(mcpPath(headers), {
    ...init,
    headers: {
      ...mcpHeaders(headers),
      ...init.headers,
      ...(typeof params.taskId === "string" ? { "Mcp-Name": params.taskId } : {}),
    },
  });
  return { response, envelope: (await response.clone().json()) as JsonRpcEnvelope };
}

const result = async (...args: Parameters<typeof send>): Promise<Result> => {
  const { envelope } = await send(...args);
  expect(envelope.error).toBeUndefined();
  return envelope.result!;
};
const getTask = (headers: Headers_, taskId: string) => result(headers, "tasks/get", { taskId });

describe("start_run as an MCP task", () => {
  let owner: TestContext;
  /** The owner on the organization endpoint, then on the one pinned to the default space. */
  let org: Headers_;
  let pinned: Headers_;
  let agentId: string;
  let modelId: string;
  let restoreSystemPackages: () => void;
  let transport: ReturnType<typeof inProcessRunTransport>;

  beforeEach(async () => {
    await truncateAll();
    await flushRedis();
    resetOidcGuardsLimiters();
    restoreSystemPackages = await installRuntimeBoundSystemPackages();
    transport = inProcessRunTransport();
    owner = await createTestContext({ orgSlug: "runtasks" });
    org = orgOnlyHeaders(owner);
    pinned = inSpace(org, owner.defaultSpaceId);
    agentId = "@runtasks/agent";
    await seedAgent({ id: agentId, orgId: owner.orgId, createdBy: owner.user.id });
    modelId = await seedScriptedModel(owner.orgId);
  });

  afterEach(async () => {
    release?.();
    release = undefined;
    // A seeded run has no loop to end it.
    await db
      .update(runs)
      .set({ status: "success", sinkClosedAt: new Date() })
      .where(and(eq(runs.status, "running"), eq(runs.packageId, agentId)));
    await waitForRunPipelineSettled();
    setInProcessRunTransport(transport);
    restoreSystemPackages();
  });

  /** Ends the wait of every model request of {@link scriptRun}. */
  let release: (() => void) | undefined;

  /** The runs publish a file then say `Done`, or fail; held at their first request until released. */
  function scriptRun(ends: "success" | "failed" = "success") {
    const gate = Promise.withResolvers<void>();
    release = gate.resolve;
    scriptModel(async (body, signal) => {
      await Promise.race([
        gate.promise,
        new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
      ]);
      if (ends === "failed")
        return Response.json({ error: { message: "The model refused" } }, { status: 400 });
      return body.includes('"role":"tool"')
        ? "Done"
        : { name: "publish_file", arguments: { name: "report.md", content: "# Report" } };
    });
  }

  const launchParams = (args: Record<string, unknown> = {}) => ({
    name: "start_run",
    arguments: {
      kind: "inline",
      manifest: inlineAgentManifest(),
      prompt: "Write the report",
      modelId,
      ...args,
    },
  });
  const inDefaultSpace = () => ({ space_id: owner.defaultSpaceId });
  const runIdOf = (taskId: unknown) => String(taskId).split(".")[1]!;
  /** `value` with the ids each run mints replaced by one, to compare two runs. */
  const withoutIds = (value: unknown) =>
    JSON.parse(
      JSON.stringify(value).replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "id"),
    ) as Result;

  /** A run of the owner in the default space. */
  const seedOwnRun = async (overrides: Partial<Parameters<typeof seedRun>[0]> = {}) => {
    const run = await seedRun({
      packageId: agentId,
      orgId: owner.orgId,
      spaceId: owner.defaultSpaceId,
      userId: owner.user.id,
      status: "running",
      ...overrides,
    });
    return { ...run, taskId: `${run.spaceId}.${run.id}` };
  };

  it("answers with a handle, polled to the result a plain call returns", async () => {
    scriptRun();
    const params = launchParams(inDefaultSpace());
    const handle = await result(org, "tools/call", params);
    expect(handle).toMatchObject({ resultType: "task", status: "working", ttlMs: null });
    expect(handle.structuredContent).toBeUndefined();
    const taskId = handle.taskId as string;
    expect(taskId).toMatch(/^[\x21-\x7e]{1,128}$/);

    const working = await getTask(org, taskId);
    expect(working).toMatchObject({
      resultType: "complete",
      taskId,
      status: "working",
      createdAt: handle.createdAt,
      ttlMs: null,
    });
    expect(working.result).toBeUndefined();

    release!();
    const row = await runEnded(runIdOf(taskId));
    const completed = await getTask(org, taskId);
    expect(completed).toMatchObject({
      status: "completed",
      lastUpdatedAt: row.completedAt!.toISOString(),
    });

    const { _meta, ...plain } = await result(org, "tools/call", params, false);
    expect(plain).toMatchObject({
      isError: false,
      structuredContent: {
        status: "success",
        done: true,
        result: { message: "Done" },
        warnings: [],
        files: [{ name: "report.md" }],
        space: { id: owner.defaultSpaceId },
      },
    });
    expect((plain.content as Array<{ type: string }>).map((block) => block.type)).toEqual([
      "text",
      "resource_link",
    ]);
    expect(withoutIds(completed.result)).toEqual(withoutIds(plain));
  }, 30_000);

  it("completes a failed run with the result a plain call returns", async () => {
    scriptRun("failed");
    const params = launchParams();
    const { taskId } = await result(pinned, "tools/call", params);
    release!();
    await runEnded(runIdOf(taskId));
    const completed = await getTask(pinned, taskId as string);
    expect(completed.status).toBe("completed");
    expect(completed.error).toBeUndefined();

    const { _meta, ...plain } = await result(pinned, "tools/call", params, false);
    expect(plain).toMatchObject({ structuredContent: { status: "failed", done: true } });
    expect(withoutIds(completed.result)).toEqual(withoutIds(plain));
  }, 30_000);

  it("continues a finished run, the new run being the task", async () => {
    await seedPublishedVersion(agentId, "1.0.0");
    await activatePackage({ orgId: owner.orgId, spaceId: owner.defaultSpaceId }, agentId);
    scriptModel(async () => "Done");
    const previous = await seedTurn(owner, agentId);
    const [scope, name] = agentId.split("/");
    const { taskId } = await result(pinned, "tools/call", {
      name: "start_run",
      arguments: {
        kind: "agent",
        scope,
        name,
        input: { message: "And then?" },
        previous_response_id: previous.id,
        modelId,
      },
    });
    const runId = runIdOf(taskId);
    expect(runId).not.toBe(previous.id);
    expect(await runEnded(runId)).toMatchObject({ previousRunId: previous.id });
    expect(await getTask(pinned, taskId as string)).toMatchObject({
      status: "completed",
      result: { structuredContent: { id: runId, status: "success" } },
    });
  }, 30_000);

  it("names the integrations a run started without, as a plain call does", async () => {
    const unconnected = "@runtasks/unconnected";
    const emptied = "@runtasks/emptied";
    for (const id of [unconnected, emptied]) await seedConnectionTestIntegration(owner, id);
    scriptRun();
    const params = launchParams({
      manifest: inlineAgentManifest([unconnected, emptied]),
      connection_overrides: { [emptied]: [] },
    });
    const handle = await result(pinned, "tools/call", params);
    const { taskId } = handle;
    // What the launch alone knows in full.
    expect(handle.statusMessage).toContain(`'${unconnected}' has no connection accessible`);
    release!();
    await runEnded(runIdOf(taskId));
    const completed = (await getTask(pinned, taskId as string)).result as Result;
    const plain = await result(pinned, "tools/call", params, false);

    const warningsOf = ({ structuredContent }: Result) =>
      (structuredContent as { warnings: Result[] }).warnings;
    const reasons = (of: Result) =>
      warningsOf(of).map(({ field, code, title, source }) => ({ field, code, title, source }));
    expect(reasons(completed)).toEqual(reasons(plain));
    expect(reasons(completed)).toMatchObject([
      { field: `integrations.${unconnected}`, code: "not_connected" },
      {
        field: `integrations.${emptied}`,
        code: "integration_unbound",
        source: "run_override",
      },
    ]);
    for (const { message } of warningsOf(completed)) expect(message).toBeString();
  }, 30_000);

  describe("a run that asks a question", () => {
    const questions = [{ question: "Which country?", choices: [{ label: "A" }, { label: "B" }] }];
    const asking = {
      ...inlineAgentManifest([PLATFORM_INTEGRATION_ID]),
      integrations_configuration: { [PLATFORM_INTEGRATION_ID]: { tools: ["ask_user"] } },
    };
    type Call = (args: Record<string, unknown>) => Promise<Result>;
    const plainCall: Call = (args) => result(org, "tools/call", launchCall(args), false);
    const launchCall = (args: Record<string, unknown>) => ({
      name: "start_run",
      arguments: { ...inDefaultSpace(), ...args },
    });

    const clients: Record<string, Call> = {
      waits: plainCall,
      "follows a task": async (args) => {
        const { taskId } = await result(org, "tools/call", launchCall(args));
        await runEnded(runIdOf(taskId));
        const task = await getTask(org, taskId as string);
        expect(task.status).toBe("completed");
        return task.result as Result;
      },
      "does not wait, and reads the run": async (args) => {
        const launched = await plainCall({ ...args, wait: 0 });
        const { id, done } = launched.structuredContent as { id: string; done: boolean };
        expect(done).toBe(false);
        const { status } = await runEnded(id);
        const read = await result(
          org,
          "tools/call",
          {
            name: "invoke_operation",
            arguments: {
              ...inDefaultSpace(),
              operation_id: "getRun",
              path_params: { id },
              query: { wait: true },
            },
          },
          false,
        );
        const [text] = read.content as { text: string }[];
        const { body } = JSON.parse(text!.text) as { body: Result };
        expect(body.status).toBe(status);
        const { asked } = (body.question ?? {}) as { asked?: { questions: unknown } };
        return {
          isError: false,
          structuredContent: { ...body, done: true, ...(asked ? { question: asked } : {}) },
        };
      },
    };
    for (const [name, call] of Object.entries(clients)) {
      it(`is answered by a client that ${name}`, async () => {
        scriptModel(async (body) =>
          body.includes('"role":"tool"') ? "Done" : { name: "ask_user", arguments: { questions } },
        );
        const asked = await call({
          kind: "inline",
          manifest: asking,
          prompt: "Write the report",
          modelId,
        });
        expect(asked).toMatchObject({
          isError: false,
          structuredContent: { status: "input_required", done: true, question: { questions } },
        });
        const { id } = asked.structuredContent as { id: string };
        const answered = await call({
          kind: "answer",
          previous_response_id: id,
          answer: { answers: [{ choices: ["B"] }] },
        });
        expect(answered).toMatchObject({
          isError: false,
          structuredContent: { status: "success", done: true },
        });
        const { id: next } = answered.structuredContent as { id: string };
        const [row] = await db.select().from(runs).where(eq(runs.id, next));
        expect(row).toMatchObject({ previousRunId: id, modelId });
        expect(await openingAnswer(owner, next)).toEqual({ answers: [{ choices: ["B"] }] });
      }, 30_000);
    }

    it("tells who waits for it how to answer", async () => {
      scriptModel(async () => ({ name: "ask_user", arguments: { questions } }));
      const args = { kind: "inline", manifest: asking, prompt: "Write the report", modelId };
      const { structuredContent } = await plainCall(args);
      expect(structuredContent).toMatchObject({
        question: { questions, how_to_answer: START_RUN_HOW_TO_ANSWER },
        space: { id: owner.defaultSpaceId },
      });
    }, 30_000);
  });

  it("completes a run that ran out of time, whose result says so", async () => {
    const { taskId } = await seedOwnRun({
      status: "timeout",
      error: "Run timed out",
      completedAt: new Date(),
    });
    expect(await getTask(pinned, taskId)).toMatchObject({
      status: "completed",
      result: { isError: false, structuredContent: { status: "timeout", error: "Run timed out" } },
    });
  });

  it("cancels the run as its route does, once, and acknowledges a second cancel", async () => {
    scriptRun();
    const { taskId } = await result(pinned, "tools/call", launchParams());
    const cancel = () => result(pinned, "tasks/cancel", { taskId });
    expect(await cancel()).toMatchObject({ resultType: "complete" });

    const cancelled = await getTask(pinned, taskId as string);
    expect(cancelled).toMatchObject({ status: "cancelled", statusMessage: "Cancelled by user" });
    expect(cancelled.result).toBeUndefined();

    expect(await cancel()).toMatchObject({ resultType: "complete" });
    await drainAudits(5_000);
    const audited = await db
      .select({ action: auditEvents.action })
      .from(auditEvents)
      .where(eq(auditEvents.resourceId, runIdOf(taskId)));
    expect(audited.filter(({ action }) => action === "run.cancelled")).toHaveLength(1);
    // The polls and the cancel add no line of their own.
    expect(
      await db
        .select({ action: auditEvents.action })
        .from(auditEvents)
        .where(
          and(eq(auditEvents.orgId, owner.orgId), eq(auditEvents.action, "mcp.operation.invoked")),
        ),
    ).toEqual([]);
  }, 30_000);

  it("acknowledges the cancel of a run that ended and leaves it as it ended", async () => {
    for (const status of ["success", "input_required"] as const) {
      const ended = await seedOwnRun({ status, completedAt: new Date() });
      await result(pinned, "tasks/cancel", { taskId: ended.taskId });
      const [row] = await db.select().from(runs).where(eq(runs.id, ended.id));
      expect(row).toMatchObject({ status, completedAt: ended.completedAt });
    }
  });

  it("tells a caller who may not cancel, and leaves the run going", async () => {
    const reader = await memberHolding(owner, [
      "mcp:read",
      "mcp:invoke",
      "agents:run",
      "runs:read-all",
    ]);
    const headers = inSpace(orgOnlyHeaders(reader), owner.defaultSpaceId);
    const run = await seedOwnRun();
    expect((await getTask(headers, run.taskId)).status).toBe("working");
    const { envelope } = await send(headers, "tasks/cancel", { taskId: run.taskId });
    expect(envelope.result).toBeUndefined();
    expect(envelope.error).toMatchObject({ code: -32600 });
    expect(envelope.error!.message).toContain("runs:cancel");
    const [row] = await db.select().from(runs).where(eq(runs.id, run.id));
    expect(row!.status).toBe("running");
  });

  it("acknowledges an update, which no run asks for", async () => {
    const { taskId } = await seedOwnRun();
    const update = await result(pinned, "tasks/update", {
      taskId,
      inputResponses: { unasked: { action: "accept" } },
    });
    expect(update).toMatchObject({ resultType: "complete" });
    expect((await getTask(pinned, taskId)).status).toBe("working");
  });

  it("says what a living run last logged, else the tool it is calling", async () => {
    const run = await seedOwnRun({ startedAt: new Date(Date.now() - 40_000) });
    const scope = { orgId: owner.orgId };
    expect((await getTask(pinned, run.taskId)).statusMessage).toBeUndefined();

    await appendTranscriptEntry(
      scope,
      { runId: run.id },
      {
        kind: "message",
        role: "assistant",
        parts: [{ type: "tool_call", id: "call_1", name: "bash", arguments: {} }],
        finish_reason: "tool_call",
      },
    );
    expect((await getTask(pinned, run.taskId)).statusMessage).toBe("Calling bash");

    for (const message of ["Reading", "Three of\n  five pages read"]) {
      await appendTranscriptEntry(
        scope,
        { runId: run.id },
        transcriptStep("log", "info", { message }),
      );
    }
    const task = await getTask(pinned, run.taskId);
    expect(task.statusMessage).toBe("Three of five pages read");
    expect(task.createdAt).toBe(run.startedAt.toISOString());
    expect(Date.parse(task.lastUpdatedAt as string)).toBeGreaterThan(run.startedAt.getTime());
    expect(task.pollIntervalMs).toBe(10_000);
  });

  it("reads and cancels under an API key's own scopes", async () => {
    const key = async (scopes: string[]) => {
      const { rawKey } = await seedApiKey({
        orgId: owner.orgId,
        spaceId: owner.defaultSpaceId,
        createdBy: owner.user.id,
        scopes: ["mcp:read", "mcp:invoke", "agents:run", "runs:read-all", ...scopes],
      });
      return { Authorization: `Bearer ${rawKey}`, "X-Org-Id": owner.orgId };
    };
    const run = await seedOwnRun();
    const reading = await key([]);
    expect((await getTask(reading, run.taskId)).status).toBe("working");
    const { envelope } = await send(reading, "tasks/cancel", { taskId: run.taskId });
    expect(envelope.error).toMatchObject({ code: -32600 });

    const cancelling = await key(["runs:cancel"]);
    await result(cancelling, "tasks/cancel", { taskId: run.taskId });
    expect((await getTask(cancelling, run.taskId)).status).toBe("cancelled");
  });

  describe("a run route that fails", () => {
    const run = { id: "run_1", status: "running", started_at: "2026-12-23T10:00:00.000Z" };
    const taskId = `spc_${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}.${run.id}`;

    /** A `tasks/*` request served over run routes that answer as `routes` says. */
    async function serve(method: string, routes: (path: string) => Response) {
      const ctx = {
        origin: "http://localhost",
        authHeaders: new Headers(),
        scope: { orgId: owner.orgId, spaceId: taskId.split(".")[0]! },
        dispatch: async (request: Request) => routes(new URL(request.url).pathname),
      } as unknown as McpToolContext;
      const init = modernMcpRequestInit(
        method,
        { taskId },
        { clientCapabilities: { extensions: { [TASKS]: {} } } },
      );
      const headers = { ...init.headers, "Mcp-Name": taskId };
      const request = new Request("http://localhost/mcp", { ...init, headers });
      const body = await request.clone().arrayBuffer();
      const response = await serveDualEraPost(
        {
          tools: [],
          serverInfo: { name: "t", version: "0" },
          options: { tasks: buildRunTaskStore(ctx, { invokes: true } as McpSurface) },
          request,
          body,
          post: parseMcpPost(body),
        },
        logger,
      );
      return (await response.json()) as JsonRpcEnvelope;
    }
    const failing = () => Response.json({ code: "internal_error" }, { status: 500 });

    it("is an internal error, not a task that does not exist", async () => {
      for (const [method, act] of [
        ["tasks/get", "read"],
        ["tasks/cancel", "cancel"],
      ] as const) {
        const { error } = await serve(method, (path) =>
          act === "cancel" && !path.endsWith("/cancel") ? Response.json(run) : failing(),
        );
        expect(error).toEqual({ code: -32603, message: `Could not ${act} the run (HTTP 500).` });
      }
    });

    it("leaves a living task without a message when only its progress cannot be read", async () => {
      const { result: task } = await serve("tasks/get", (path) =>
        path.endsWith("/progress")
          ? new Response("Bad gateway", { status: 502 })
          : Response.json(run),
      );
      expect(task).toMatchObject({ taskId, status: "working", lastUpdatedAt: run.started_at });
      expect(task!.statusMessage).toBeUndefined();
    });
  });

  describe("a task the caller does not reach is not found", () => {
    /** Every `tasks/*` method answers `taskId` as it answers a run that does not exist. */
    async function expectNotFound(headers: Headers_, taskId: string) {
      for (const [method, extra] of [
        ["tasks/get", {}],
        ["tasks/cancel", {}],
        ["tasks/update", { inputResponses: {} }],
      ] as const) {
        const { envelope } = await send(headers, method, { taskId, ...extra });
        expect({ taskId, method, error: envelope.error }).toEqual({
          taskId,
          method,
          error: NOT_FOUND,
        });
      }
    }
    const statusOf = async (id: string) =>
      (await db.select({ status: runs.status }).from(runs).where(eq(runs.id, id)))[0]!.status;

    it("malformed, unknown, or another member's", async () => {
      const operator = await memberContext(owner, "member", "operator");
      const run = await seedOwnRun();
      const unknown = `${owner.defaultSpaceId}.run_${crypto.randomUUID()}`;
      for (const headers of [org, pinned]) {
        for (const taskId of [
          unknown,
          run.id,
          owner.defaultSpaceId,
          `${owner.defaultSpaceId}.`,
          `.${run.id}`,
          `${run.taskId}.x`,
          `${run.taskId}/cancel`,
          `${owner.defaultSpaceId}.run_`,
          "",
        ]) {
          await expectNotFound(headers, taskId);
        }
      }
      await expectNotFound(orgOnlyHeaders(operator), run.taskId);
      await expectNotFound(inSpace(orgOnlyHeaders(operator), owner.defaultSpaceId), run.taskId);
      expect(await statusOf(run.id)).toBe("running");
    });

    it("of another space, where the endpoint or the caller does not enter it", async () => {
      const operator = await memberContext(owner, "member", "operator");
      const team = await seedSpace({ orgId: owner.orgId, name: "Team", visibility: "closed" });
      await seedSpaceMember({
        spaceId: team.id,
        userId: operator.user.id,
        presetRole: "operator",
      });
      const run = await seedOwnRun({ spaceId: team.id, userId: operator.user.id });

      // The organization endpoint enters the space the id names, and says it in the result.
      const headers = orgOnlyHeaders(operator);
      expect((await getTask(headers, run.taskId)).status).toBe("working");
      // Pinned to another space, it is out of reach, as under another space's name.
      await expectNotFound(inSpace(headers, owner.defaultSpaceId), run.taskId);
      await expectNotFound(headers, `${owner.defaultSpaceId}.${run.id}`);
      const here = await seedOwnRun({ userId: operator.user.id });
      await expectNotFound(inSpace(headers, owner.defaultSpaceId), `${team.id}.${here.id}`);
      // A member who holds no role in the space.
      const outsider = await memberContext(owner, "member", "operator");
      await expectNotFound(orgOnlyHeaders(outsider), run.taskId);
      expect(await statusOf(run.id)).toBe("running");

      await db
        .update(runs)
        .set({ status: "success", completedAt: new Date() })
        .where(eq(runs.id, run.id));
      expect(await getTask(headers, run.taskId)).toMatchObject({
        status: "completed",
        result: { structuredContent: { space: { id: team.id, name: "Team" } } },
      });
    });

    it("in a space where the caller's role runs no operation over MCP", async () => {
      const operator = await memberContext(owner, "member", "operator");
      const reading = await seedSpace({ orgId: owner.orgId, name: "Reading" });
      await seedSpaceMember({
        spaceId: reading.id,
        userId: operator.user.id,
        presetRole: "viewer",
      });
      const run = await seedOwnRun({ spaceId: reading.id, userId: operator.user.id });
      await expectNotFound(orgOnlyHeaders(operator), run.taskId);
      expect(await statusOf(run.id)).toBe("running");
    });
  });

  describe("a call that is not a task", () => {
    it("returns the run right after the launch with wait: 0", async () => {
      scriptRun();
      const launched = await result(pinned, "tools/call", launchParams({ wait: 0 }));
      expect(launched.resultType).not.toBe("task");
      expect(launched.taskId).toBeUndefined();
      expect(launched.structuredContent).toMatchObject({ done: false, warnings: [] });
    }, 30_000);

    it("is a tool error when the launch is refused", async () => {
      const refused = await result(pinned, "tools/call", {
        name: "start_run",
        arguments: { kind: "agent", scope: "@runtasks", name: "missing" },
      });
      expect(refused).toMatchObject({ isError: true, structuredContent: { status: 404 } });
      expect(refused.taskId).toBeUndefined();
      expect(await db.select({ id: runs.id }).from(runs)).toEqual([]);
    });

    it("waits for a client that declares no extension, which is refused tasks/*", async () => {
      scriptRun();
      release!();
      const plain = await result(pinned, "tools/call", launchParams(), false);
      expect(plain.taskId).toBeUndefined();
      expect(plain.structuredContent).toMatchObject({ done: true, status: "success" });

      const { taskId } = await seedOwnRun();
      const { envelope } = await send(pinned, "tasks/get", { taskId }, false);
      expect(envelope.error?.code).toBe(-32021);
    }, 30_000);

    it("is neither offered nor served to a 2025 client", async () => {
      const { envelope: opened } = await legacy(pinned, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: { extensions: { [TASKS]: {} } },
          clientInfo: { name: "t", version: "0" },
        },
      });
      expect(JSON.stringify(opened.result!.capabilities)).not.toContain(TASKS);

      const { taskId } = await seedOwnRun();
      const { envelope } = await legacy(pinned, {
        jsonrpc: "2.0",
        id: 2,
        method: "tasks/get",
        params: { taskId },
      });
      expect(envelope.error?.code).toBe(-32601);

      scriptRun();
      const { envelope: launched } = await legacy(pinned, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: launchParams({ wait: 1 }),
      });
      expect(launched.result!.taskId).toBeUndefined();
      expect(launched.result!.structuredContent).toMatchObject({ done: false });
    }, 30_000);
  });

  describe("server/discover", () => {
    const extensionsOf = async (headers: Headers_) => {
      const { capabilities } = await result(headers, "server/discover");
      return Object.keys(
        ((capabilities as Result).extensions as Record<string, unknown> | undefined) ?? {},
      ).sort();
    };
    const SKILLS = "io.modelcontextprotocol/skills";

    it("offers the extension beside skills, only with start_run", async () => {
      const viewer = await memberContext(owner, "member", "viewer");
      expect(await extensionsOf(org)).toEqual([SKILLS, TASKS]);
      expect(await extensionsOf(pinned)).toEqual([SKILLS, TASKS]);
      const headers = inSpace(orgOnlyHeaders(viewer), owner.defaultSpaceId);
      expect(await extensionsOf(headers)).toEqual([SKILLS]);
      const { taskId } = await seedOwnRun();
      const { envelope } = await send(headers, "tasks/get", { taskId });
      expect(envelope.error?.code).toBe(-32601);
    });

    it("asks an access token without mcp:invoke for that scope", async () => {
      const { authorize } = await registerMcpClient(app, owner);
      const headersOf = async (scope: string) => ({
        Authorization: `Bearer ${String((await authorize({ scope })).token.access_token)}`,
        "X-Org-Id": owner.orgId,
      });
      const read = await headersOf("openid mcp:read");
      const full = await headersOf("openid mcp:read mcp:invoke");
      expect(await extensionsOf(read)).toEqual([SKILLS]);
      expect(await extensionsOf(full)).toEqual([SKILLS, TASKS]);

      const run = await seedOwnRun();
      for (const method of ["tasks/get", "tasks/cancel"]) {
        const { response } = await send(read, method, { taskId: run.taskId });
        expect(response.status).toBe(403);
        expect(response.headers.get("WWW-Authenticate")).toContain('scope="mcp:read mcp:invoke"');
      }
      expect((await getTask(full, run.taskId)).status).toBe("working");
    });
  });

  it("is driven end to end by the SDK's own client", async () => {
    scriptRun();
    const tasks = new TasksClientExtension();
    const client = new Client(
      { name: "sdk", version: "1" },
      { versionNegotiation: { mode: { pin: MODERN_PROTOCOL_VERSION } }, extensions: [tasks] },
    );
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://localhost${mcpPath(org)}`), {
        fetch: async (url, init) => app.request(String(url), init),
        requestInit: { headers: mcpHeaders(org) },
      }),
    );
    try {
      await client.listTools();
      const outcome = await tasks.callTool(launchParams(inDefaultSpace()));
      if (outcome.kind !== "task") throw new Error("expected a task");
      const seen: string[] = [];
      const ended = await tasks.waitFor(outcome.task.taskId, {
        pollIntervalMs: 50,
        onUpdate: (task) => {
          seen.push(task.status);
          release!();
        },
      });
      expect(seen[0]).toBe("working");
      // The client checked the result against `start_run`'s own outputSchema.
      expect(ended).toMatchObject({
        status: "completed",
        result: { isError: false, structuredContent: { result: { message: "Done" } } },
      });
      const second = await tasks.callTool(launchParams({ ...inDefaultSpace(), wait: 0 }));
      expect(second.kind).toBe("result");
    } finally {
      await client.close();
    }
  }, 30_000);
});
