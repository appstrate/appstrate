// SPDX-License-Identifier: Apache-2.0

/**
 * The Tasks extension as a server built here serves it: offered and answered only on the
 * 2026-07-28 leg, only from a store it was given, and a handle told apart from a tool's result.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import {
  parseMcpPost,
  serveDualEraPost,
  type AppstrateToolDefinition,
  type DetailedTask,
  type TaskStore,
} from "../src/index.ts";
import { modernMcpRequestInit } from "../src/testing.ts";

const TASKS = "io.modelcontextprotocol/tasks";
const URL_ = "http://mcp.test/mcp";
const logger = { debug: () => {}, warn: () => {} };

const known: DetailedTask = {
  taskId: "task-1",
  status: "working",
  createdAt: "2026-01-01T00:00:00.000Z",
  lastUpdatedAt: "2026-01-01T00:00:00.000Z",
  ttlMs: null,
};

/** What the store was asked. */
const asked: unknown[] = [];
const store: TaskStore = {
  create: async ({ context }) => {
    asked.push({ create: context });
    return known;
  },
  get: async (taskId) => (taskId === known.taskId ? known : undefined),
  update: async (taskId) => taskId === known.taskId,
  cancel: async (taskId) => {
    asked.push({ cancel: taskId });
    return taskId === known.taskId;
  },
};

/** Answers with a task to a request that takes one, else with `count`, which must be a number. */
const count = (answer: unknown): AppstrateToolDefinition => ({
  descriptor: {
    name: "count",
    inputSchema: { type: "object" },
    outputSchema: {
      type: "object",
      properties: { count: { type: "number" } },
      required: ["count"],
    },
  },
  handler: async (_args, extra) =>
    extra.createTask
      ? extra.createTask({ from: "count" })
      : { content: [], structuredContent: { count: answer } },
});
const forged: AppstrateToolDefinition = {
  ...count(0),
  handler: async () => ({ ...known, content: [], resultType: "task" }),
};

interface Options {
  tasks?: TaskStore;
  tool?: AppstrateToolDefinition;
  declares?: boolean;
}

async function serve(request: Request, { tasks = store, tool = count(1) }: Options) {
  const body = await request.arrayBuffer();
  const response = await serveDualEraPost(
    {
      tools: [tool],
      serverInfo: { name: "tasks", version: "1" },
      options: { tasks },
      request,
      trustedOrigins: [],
      body,
      post: parseMcpPost(body),
    },
    logger,
  );
  const text = await response.text();
  const data = text.split("\n").findLast((line) => line.startsWith("data: "));
  return JSON.parse(data ? data.slice("data: ".length) : text) as Record<string, any>;
}

function modern(method: string, params: Record<string, unknown> = {}, options: Options = {}) {
  const init = modernMcpRequestInit(method, params, {
    clientCapabilities: options.declares === false ? {} : { extensions: { [TASKS]: {} } },
  });
  const headers = new Headers(init.headers);
  if (typeof params.taskId === "string") headers.set("Mcp-Name", params.taskId);
  return serve(new Request(URL_, { ...init, headers }), options);
}

const legacy = (method: string, params: Record<string, unknown> = {}) =>
  serve(
    new Request(URL_, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-11-25",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    {},
  );

beforeEach(() => {
  asked.length = 0;
});

describe("the Tasks extension", () => {
  it("is offered on 2026-07-28 only, and only with a store", async () => {
    const offered = await modern("server/discover");
    expect(offered.result.capabilities.extensions).toEqual({ [TASKS]: {} });

    const init = modernMcpRequestInit("server/discover", {});
    const body = await new Request(URL_, init).arrayBuffer();
    const bare = await serveDualEraPost(
      {
        tools: [],
        serverInfo: { name: "tasks", version: "1" },
        options: {},
        request: new Request(URL_, init),
        trustedOrigins: [],
        body,
        post: parseMcpPost(body),
      },
      logger,
    );
    expect(await bare.text()).not.toContain(TASKS);

    const opened = await legacy("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: { extensions: { [TASKS]: {} } },
      clientInfo: { name: "t", version: "0" },
    });
    expect(JSON.stringify(opened.result)).not.toContain(TASKS);
    expect((await legacy("tasks/get", { taskId: known.taskId })).error.code).toBe(-32601);
  });

  it("answers a handle in place of a result, with no output of the tool's to check", async () => {
    const { result } = await modern("tools/call", { name: "count", arguments: {} });
    expect(result).toMatchObject({ ...known, resultType: "task" });
    expect(result.structuredContent).toBeUndefined();
    expect(asked).toEqual([{ create: { from: "count" } }]);
  });

  it("hands no createTask to a request that does not declare it, nor on 2025", async () => {
    const call = { name: "count", arguments: {} };
    const answers = [
      await modern("tools/call", call, { declares: false }),
      await legacy("tools/call", call),
    ];
    for (const { result } of answers) expect(result.structuredContent).toEqual({ count: 1 });
    expect(asked).toEqual([]);
  });

  it("still checks a tool's own result against its outputSchema", async () => {
    const { error } = await modern(
      "tools/call",
      { name: "count", arguments: {} },
      { declares: false, tool: count("one") },
    );
    expect(error.code).toBe(-32603);
  });

  it("refuses a handle given to a request that takes none", async () => {
    const { error } = await modern(
      "tools/call",
      { name: "count", arguments: {} },
      { declares: false, tool: forged },
    );
    expect(error).toMatchObject({ code: -32603, message: expect.stringContaining("task") });
    expect(asked).toEqual([]);
  });

  it("answers tasks/* from the store, and not found for what it does not hold", async () => {
    const { taskId } = known;
    expect((await modern("tasks/get", { taskId })).result).toMatchObject(known);
    expect((await modern("tasks/cancel", { taskId })).result.resultType).toBe("complete");
    expect((await modern("tasks/update", { taskId, inputResponses: {} })).result).toBeDefined();
    for (const [method, params] of [
      ["tasks/get", {}],
      ["tasks/cancel", {}],
      ["tasks/update", { inputResponses: {} }],
    ] as const) {
      const { error } = await modern(method, { taskId: "task-2", ...params });
      expect(error).toMatchObject({ code: -32602, message: "Task not found" });
    }
  });
});
