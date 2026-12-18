// SPDX-License-Identifier: Apache-2.0

import { afterEach, describe, expect, it } from "bun:test";
import type { SkillEntry } from "@appstrate/core/skill-uri";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  createMcpHttpClient,
  ErrorCode,
  McpError,
  parseMcpPost,
  ResourceNotFoundError,
  serveDualEraPost,
  type AppstratePromptProvider,
  type AppstrateRequestExtra,
  type AppstrateResourceProvider,
  type AppstrateSkillProvider,
  type AppstrateToolDefinition,
} from "../src/index.ts";
import { forgetProtocolEras, handlerFetch, MODERN_PROTOCOL_VERSION } from "../src/testing.ts";

const SKILLS_EXTENSION = "io.modelcontextprotocol/skills";
const URL_ = "http://mcp.test/mcp";

const ENTRY: SkillEntry = {
  uri: "skill://space/acme/refunds/refunds/SKILL.md",
  frontmatter: { name: "refunds", description: "Process refunds" },
  resources: [
    {
      uri: "skill://space/acme/refunds/refunds/SKILL.md",
      digest: `sha256:${"0".repeat(64)}`,
      size: 42,
    },
  ],
};

const resources: AppstrateResourceProvider = {
  list: () => [{ uri: ENTRY.uri, name: "refunds", mimeType: "text/markdown" }],
  read: (uri) => {
    if (uri !== ENTRY.uri) {
      throw new ResourceNotFoundError(uri, "Resource not found");
    }
    return { contents: [{ uri, mimeType: "text/markdown", text: "# Refunds" }] };
  },
};

const skills: AppstrateSkillProvider = {
  list: () => [ENTRY],
  get: (uri) => {
    if (uri === ENTRY.uri) return ENTRY;
    throw new McpError(ErrorCode.InvalidParams, `Unknown skill: ${uri}`);
  },
};

const prompts: AppstratePromptProvider = {
  list: () => [{ name: "greet", arguments: [{ name: "who", required: true }] }],
  get: (name, args) => {
    if (name !== "greet")
      throw new McpError(ErrorCode.InvalidParams, `Invalid prompt name: ${name}`);
    return { messages: [{ role: "user", content: { type: "text", text: `Hello ${args.who}` } }] };
  },
};

/** What the `held` tool saw of its request, and how to release it. */
const held: { extra?: AppstrateRequestExtra; release?: () => void } = {};

const tools: AppstrateToolDefinition[] = [
  {
    descriptor: {
      name: "echo",
      inputSchema: { type: "object", properties: { text: { type: "string" } } },
    },
    handler: async (args) => ({ content: [{ type: "text", text: String(args.text) }] }),
  },
  {
    descriptor: { name: "progress", inputSchema: { type: "object" } },
    handler: async (_args, extra) => {
      const progressToken = extra._meta?.progressToken;
      if (progressToken !== undefined) {
        await extra.sendNotification({
          method: "notifications/progress",
          params: { progressToken, progress: 1, total: 2 },
        });
      }
      return { content: [{ type: "text", text: "done" }] };
    },
  },
  {
    descriptor: { name: "held", inputSchema: { type: "object" } },
    handler: async (_args, extra) => {
      held.extra = extra;
      await new Promise<void>((resolve) => {
        held.release = resolve;
        extra.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      return { content: [{ type: "text", text: "released" }] };
    },
  },
];

/** What the endpoint logged. */
const logs: { level: "debug" | "warn"; message: string; data?: Record<string, unknown> }[] = [];
const logger = {
  debug: (message: string, data?: Record<string, unknown>) =>
    logs.push({ level: "debug", message, data }),
  warn: (message: string, data?: Record<string, unknown>) =>
    logs.push({ level: "warn", message, data }),
};

/** The endpoint as the platform router drives it: body read first, then served with `served`. */
async function endpointWith(
  served: AppstrateToolDefinition[],
  request: Request,
): Promise<Response> {
  if (request.method !== "POST") return new Response(null, { status: 405 });
  const body = await request.arrayBuffer();
  return serveDualEraPost(
    {
      tools: served,
      serverInfo: { name: "dual", version: "1.2.3" },
      options: { instructions: "Use the tools.", resources, skills, prompts },
      request,
      body,
      post: parseMcpPost(body),
    },
    logger,
  );
}

const endpoint = (request: Request) => endpointWith(tools, request);

const META_KEYS = {
  "io.modelcontextprotocol/protocolVersion": MODERN_PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
  "io.modelcontextprotocol/clientCapabilities": { extensions: { [SKILLS_EXTENSION]: {} } },
};

interface WireOptions {
  version?: string;
  headerMethod?: string;
  name?: string;
  meta?: Record<string, unknown>;
  signal?: AbortSignal;
}

function modernRequest(method: string, params: Record<string, unknown> = {}, o: WireOptions = {}) {
  const version = o.version ?? MODERN_PROTOCOL_VERSION;
  const body = {
    jsonrpc: "2.0",
    id: 7,
    method,
    params: {
      ...params,
      _meta: { ...META_KEYS, "io.modelcontextprotocol/protocolVersion": version, ...o.meta },
    },
  };
  return new Request(URL_, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": version,
      "mcp-method": o.headerMethod ?? method,
      ...(o.name ? { "mcp-name": o.name } : {}),
    },
    body: JSON.stringify(body),
    ...(o.signal ? { signal: o.signal } : {}),
  });
}

function legacyRequest(body: string | object) {
  return new Request(URL_, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-11-25",
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

/** The JSON-RPC message of a JSON answer, or the last one of an SSE answer. */
async function rpc(response: Response): Promise<Record<string, any>> {
  const messages = await rpcMessages(response);
  return messages.at(-1)!;
}

async function rpcMessages(response: Response): Promise<Record<string, any>[]> {
  const text = await response.text();
  if (!response.headers.get("content-type")?.startsWith("text/event-stream")) {
    return [JSON.parse(text)];
  }
  return text
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice("data: ".length)));
}

const callModern = async (method: string, params?: Record<string, unknown>, o?: WireOptions) =>
  rpc(await endpoint(modernRequest(method, params, o)));

afterEach(() => {
  forgetProtocolEras();
  logs.length = 0;
  held.extra = undefined;
  held.release = undefined;
});

describe("serveDualEraPost — Appstrate's own client, both eras", () => {
  /** The endpoint behind a probe it cannot answer: the client falls back to `initialize`. */
  const probeDown = async (request: Request) =>
    (await request.clone().text()).includes('"server/discover"')
      ? new Response("down", { status: 503 })
      : endpoint(request);

  for (const [era, served] of [
    ["modern", endpoint],
    ["legacy", probeDown],
  ] as const) {
    it(`negotiates ${era} and reads the same surface`, async () => {
      const client = await createMcpHttpClient(URL_, { fetch: handlerFetch(served) });
      try {
        expect(client.getProtocol()?.era).toBe(era);
        expect(client.getInstructions()).toBe("Use the tools.");
        expect(client.getServerCapabilities()?.extensions?.[SKILLS_EXTENSION]).toEqual({});
        expect((await client.listTools()).tools.map((t) => t.name)).toEqual([
          "echo",
          "progress",
          "held",
        ]);
        expect(await client.callTool({ name: "echo", arguments: { text: "hi" } })).toMatchObject({
          content: [{ type: "text", text: "hi" }],
        });
        expect(await client.listSkills()).toEqual({ skills: [ENTRY] });
        expect(await client.readResource({ uri: ENTRY.uri })).toMatchObject({
          contents: [{ uri: ENTRY.uri, text: "# Refunds" }],
        });
        expect(await client.listPrompts()).toEqual({
          prompts: [{ name: "greet", arguments: [{ name: "who", required: true }] }],
        });
        expect(await client.getPrompt({ name: "greet", arguments: { who: "Ada" } })).toMatchObject({
          messages: [{ role: "user", content: { type: "text", text: "Hello Ada" } }],
        });
      } finally {
        await client.close();
      }
    });
  }

  it("delivers a progress notification before the result on the modern era", async () => {
    const client = await createMcpHttpClient(URL_, { fetch: handlerFetch(endpoint) });
    const seen: unknown[] = [];
    try {
      expect(client.getProtocol()?.era).toBe("modern");
      const result = await client.callTool(
        { name: "progress" },
        { onProgress: (progress) => seen.push(progress) },
      );
      expect(result).toMatchObject({ content: [{ type: "text", text: "done" }] });
      expect(seen).toEqual([{ progress: 1, total: 2 }]);
    } finally {
      await client.close();
    }
  });
});

describe("serveDualEraPost — modern wire", () => {
  it("answers server/discover with the version, capabilities, instructions and identity", async () => {
    const { result } = await callModern("server/discover");
    expect(result.supportedVersions).toContain(MODERN_PROTOCOL_VERSION);
    expect(result.capabilities.extensions[SKILLS_EXTENSION]).toEqual({});
    expect(result.capabilities.tools).toBeDefined();
    expect(result.capabilities.resources).toBeDefined();
    expect(result.instructions).toBe("Use the tools.");
    expect(result._meta["io.modelcontextprotocol/serverInfo"]).toMatchObject({
      name: "dual",
      version: "1.2.3",
    });
  });

  it("marks every per-caller result private and uncached", async () => {
    for (const [method, params] of [
      ["server/discover", {}],
      ["tools/list", {}],
      ["resources/list", {}],
      ["resources/read", { uri: ENTRY.uri }],
      ["prompts/list", {}],
      ["skills/list", {}],
      ["skills/get", { uri: ENTRY.uri }],
    ] as const) {
      const name = method === "resources/read" ? ENTRY.uri : undefined;
      const { result } = await callModern(method, params, name ? { name } : {});
      expect(result).toMatchObject({ resultType: "complete", ttlMs: 0, cacheScope: "private" });
    }
    expect((await callModern("skills/list")).result.skills).toEqual([ENTRY]);
    expect((await callModern("skills/get", { uri: ENTRY.uri })).result.skill).toEqual(ENTRY);
  });

  it("refuses an unsupported version with -32022 naming the supported ones, logged as a rejection", async () => {
    const { error } = await callModern("tools/list", {}, { version: "2099-01-01" });
    expect(error.code).toBe(-32022);
    expect(error.data.supported).toContain(MODERN_PROTOCOL_VERSION);
    expect(logs).toEqual([
      {
        level: "debug",
        message: "mcp.modern_request_rejected",
        data: { error: expect.any(String), status: 400 },
      },
    ]);
  });

  it("serves a request without an Accept header", async () => {
    const headers = new Headers(modernRequest("tools/list").headers);
    headers.delete("accept");
    const request = new Request(modernRequest("tools/list"), { headers });
    expect(request.headers.has("accept")).toBe(false);
    const response = await endpoint(request);
    expect(response.status).toBe(200);
    expect((await rpc(response)).result.tools).toHaveLength(3);
  });

  it("refuses a modern version header without the _meta envelope with -32602", async () => {
    const request = new Request(URL_, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": MODERN_PROTOCOL_VERSION,
        "mcp-method": "tools/list",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list", params: {} }),
    });
    const { error } = await rpc(await endpoint(request));
    expect(error.code).toBe(ErrorCode.InvalidParams);
  });

  it("refuses an Mcp-Method header that disagrees with the body with -32020", async () => {
    const { error } = await callModern("tools/list", {}, { headerMethod: "prompts/list" });
    expect(error.code).toBe(-32020);
    // A plain `Error` from the SDK: only the answer's 4xx says it is the client's mistake.
    expect(logs.map((log) => log.message)).toEqual(["mcp.modern_request_rejected"]);
  });

  it("answers an unknown method with HTTP 404 and -32601, an unknown tool with -32602", async () => {
    const unknownMethod = await endpoint(modernRequest("skills/nope"));
    expect(unknownMethod.status).toBe(404);
    expect((await rpc(unknownMethod)).error.code).toBe(ErrorCode.MethodNotFound);
    const unknownTool = await callModern("tools/call", { name: "nope" }, { name: "nope" });
    expect(unknownTool.error).toMatchObject({
      code: ErrorCode.InvalidParams,
      message: "Unknown tool: nope",
    });
  });

  it("refuses skills/get without a uri with -32602", async () => {
    expect((await callModern("skills/get")).error.code).toBe(ErrorCode.InvalidParams);
  });

  it("answers an unknown resource with -32602 carrying the data, on either era", async () => {
    const uri = "skill://space/acme/other/other/SKILL.md";
    const legacy = await rpc(
      await endpoint(
        legacyRequest({ jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri } }),
      ),
    );
    for (const { error } of [await callModern("resources/read", { uri }, { name: uri }), legacy]) {
      expect(error).toEqual({
        code: ErrorCode.InvalidParams,
        message: "Resource not found",
        data: { uri },
      });
    }
  });

  it("answers JSON without a progress token, SSE with the notification first with one", async () => {
    const plain = await endpoint(
      modernRequest("tools/call", { name: "progress" }, { name: "progress" }),
    );
    expect(plain.headers.get("content-type")).toStartWith("application/json");
    expect((await rpc(plain)).result.content).toEqual([{ type: "text", text: "done" }]);

    const streamed = await endpoint(
      modernRequest(
        "tools/call",
        { name: "progress" },
        { name: "progress", meta: { progressToken: "p" } },
      ),
    );
    expect(streamed.headers.get("content-type")).toStartWith("text/event-stream");
    const messages = await rpcMessages(streamed);
    expect(messages.map((m) => m.method ?? "result")).toEqual(["notifications/progress", "result"]);
    expect(messages[0]!.params).toMatchObject({ progressToken: "p", progress: 1 });
    expect(messages[1]!.result.content).toEqual([{ type: "text", text: "done" }]);
  });

  it("aborts the handler's signal when the client aborts the request", async () => {
    const controller = new AbortController();
    const pending = endpoint(
      modernRequest("tools/call", { name: "held" }, { name: "held", signal: controller.signal }),
    ).catch(() => undefined);
    while (!held.extra) await new Promise((r) => setTimeout(r, 5));
    expect(held.extra.signal.aborted).toBe(false);
    controller.abort();
    await pending;
    expect(held.extra.signal.aborted).toBe(true);
  });
});

describe("serveDualEraPost — per-request surfaces", () => {
  it("lists the same resources on both eras", async () => {
    const modern = await callModern("resources/list");
    const legacy = await rpc(
      await endpoint(
        legacyRequest({ jsonrpc: "2.0", id: 1, method: "resources/list", params: {} }),
      ),
    );
    const listed = [{ uri: ENTRY.uri, name: "refunds", mimeType: "text/markdown" }];
    expect(modern.result.resources).toEqual(listed);
    expect(legacy.result.resources).toEqual(listed);
  });

  it("answers two concurrent modern requests each from the surface it was served with", async () => {
    const [full, narrow] = await Promise.all([
      endpointWith(tools, modernRequest("tools/list")),
      endpointWith([tools[0]!], modernRequest("tools/list")),
    ]);
    const names = async (response: Response) =>
      (await rpc(response)).result.tools.map((t: { name: string }) => t.name);
    expect(await names(full)).toEqual(["echo", "progress", "held"]);
    expect(await names(narrow)).toEqual(["echo"]);
  });

  it("throws a registration error to the caller on both eras", async () => {
    const duplicated = [tools[0]!, tools[0]!];
    const initialize = legacyRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "t", version: "1" },
      },
    });
    for (const request of [initialize, modernRequest("server/discover")]) {
      await expect(endpointWith(duplicated, request)).rejects.toThrow(
        "duplicate tool registration for 'echo'",
      );
    }
  });
});

describe("serveDualEraPost — legacy wire", () => {
  it("answers initialize as JSON with the skills extension declared", async () => {
    const response = await endpoint(
      legacyRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "test", version: "1" },
        },
      }),
    );
    expect(response.headers.get("content-type")).toStartWith("application/json");
    const { result } = await rpc(response);
    expect(result.protocolVersion).toBe("2025-11-25");
    expect(result.capabilities.extensions[SKILLS_EXTENSION]).toEqual({});
    expect(result.instructions).toBe("Use the tools.");
  });

  it("answers an unparsable body with -32700", async () => {
    const { error } = await rpc(await endpoint(legacyRequest("{nope")));
    expect(error.code).toBe(-32700);
  });
});

describe("serveDualEraPost — 2026-07-28 tools (SEP-2106) on both eras", () => {
  const LIST = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "array",
    items: { $ref: "#/$defs/Item" },
    $defs: { Item: { type: "object", properties: { n: { type: "number" } }, required: ["n"] } },
  };
  const NULLABLE = { type: ["null", "object"], properties: { id: { type: "string" } } };
  const OBJECT = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] };

  /** Returns `args.value` as its `structuredContent`, with no text block of its own. */
  const relay = (
    name: string,
    outputSchema?: Record<string, unknown>,
  ): AppstrateToolDefinition => ({
    descriptor: {
      name,
      inputSchema: { type: "object" },
      ...(outputSchema ? { outputSchema } : {}),
    },
    // A relay hands back any JSON value here, whatever the v1 type of the result says.
    handler: async (args) => ({ content: [], structuredContent: args.value }) as never,
  });
  const relayed = [
    relay("list", LIST),
    relay("nullable", NULLABLE),
    relay("object", OBJECT),
    relay("untyped"),
  ];
  const serve = (request: Request) => endpointWith(relayed, request);

  /** Each call: tool, value, and the `structuredContent` a 2025 client receives. */
  const CALLS: [string, unknown, unknown][] = [
    ["list", [{ n: 1 }], { result: [{ n: 1 }] }],
    ["nullable", null, { result: null }],
    ["nullable", { id: "x" }, { result: { id: "x" } }],
    ["object", { ok: true }, { ok: true }],
    ["untyped", [1, 2], { result: [1, 2] }],
  ];

  const legacyRpc = async (method: string, params: Record<string, unknown> = {}) => {
    const response = await serve(legacyRequest({ jsonrpc: "2.0", id: 1, method, params }));
    expect(response.headers.get("content-type")).toStartWith("application/json");
    return rpc(response);
  };

  it("lists on the 2025 wire each non-object outputSchema wrapped, its $ref rebased, an object one as is", async () => {
    const { result } = await legacyRpc("tools/list");
    expect(Object.fromEntries(result.tools.map((t: any) => [t.name, t.outputSchema]))).toEqual({
      list: {
        $schema: LIST.$schema,
        type: "object",
        properties: { result: { ...LIST, items: { $ref: "#/properties/result/$defs/Item" } } },
        required: ["result"],
      },
      nullable: { type: "object", properties: { result: NULLABLE }, required: ["result"] },
      object: OBJECT,
      untyped: undefined,
    });
  });

  it("answers a 2025 client with each value wrapped as its listed schema says, a text fallback for a non-object one", async () => {
    const { result } = await legacyRpc("tools/call", {
      name: "untyped",
      arguments: { value: [1, 2] },
    });
    expect(result.content).toEqual([{ type: "text", text: "[1,2]" }]);

    const client = new Client({ name: "v1", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(URL_), { fetch: handlerFetch(serve) }),
    );
    try {
      await client.listTools();
      for (const [name, value, legacy] of CALLS) {
        const called = await client.callTool({ name, arguments: { value } });
        expect(called.structuredContent).toEqual(legacy as Record<string, unknown>);
      }
    } finally {
      await client.close();
    }
  });

  it("serves the tools verbatim on the 2026-07-28 wire", async () => {
    const client = await createMcpHttpClient(URL_, { era: "modern", fetch: handlerFetch(serve) });
    try {
      const listed = (await client.listTools()).tools.find((t) => t.name === "list");
      expect(listed?.outputSchema as unknown).toEqual(LIST);
      for (const [name, value] of CALLS) {
        const called = await client.callTool({ name, arguments: { value } });
        expect(called.structuredContent as unknown).toEqual(value);
      }
    } finally {
      await client.close();
    }
  });

  it("refuses a value outside the tool's own schema on both eras", async () => {
    const legacy = await legacyRpc("tools/call", { name: "object", arguments: { value: [] } });
    expect(legacy.error.code).toBe(ErrorCode.InternalError);
    const modern = await rpc(
      await serve(
        modernRequest(
          "tools/call",
          { name: "object", arguments: { value: [] } },
          { name: "object" },
        ),
      ),
    );
    expect(modern.error.code).toBe(ErrorCode.InternalError);
  });

  it("answers a 2025 request carrying a progress token over SSE, the notification first", async () => {
    const response = await endpoint(
      legacyRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "progress", _meta: { progressToken: "p" } },
      }),
    );
    expect(response.headers.get("content-type")).toStartWith("text/event-stream");
    const messages = await rpcMessages(response);
    expect(messages.map((m) => m.method ?? "result")).toEqual(["notifications/progress", "result"]);
  });
});
