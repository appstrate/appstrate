// SPDX-License-Identifier: Apache-2.0

import { afterEach, describe, expect, it } from "bun:test";
import type { SkillEntry } from "@appstrate/core/skill-uri";
import {
  createMcpHttpClient,
  ErrorCode,
  McpError,
  parseMcpPost,
  type AppstratePromptProvider,
  type AppstrateRequestExtra,
  type AppstrateResourceProvider,
  type AppstrateSkillProvider,
  type AppstrateToolDefinition,
} from "@appstrate/mcp-transport";
import {
  forgetProtocolEras,
  handlerFetch,
  MODERN_PROTOCOL_VERSION,
} from "@appstrate/mcp-transport/testing";
import { createDualEraPostServer } from "../../../../src/modules/mcp/dual-era.ts";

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
      throw new McpError(-32002, "Resource not found", { uri });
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

const errors: Error[] = [];
const serve = createDualEraPostServer((error) => errors.push(error));

/** The endpoint as the platform router drives it: body read first, then served with `served`. */
async function endpointWith(
  served: AppstrateToolDefinition[],
  request: Request,
): Promise<Response> {
  if (request.method !== "POST") return new Response(null, { status: 405 });
  const body = await request.arrayBuffer();
  return serve({
    tools: served,
    serverInfo: { name: "dual", version: "1.2.3" },
    options: { instructions: "Use the tools.", resources, skills, prompts },
    request,
    body,
    post: parseMcpPost(body),
  });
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
  held.extra = undefined;
  held.release = undefined;
});

describe("createDualEraPostServer — Appstrate's own client, both eras", () => {
  for (const era of ["auto", "legacy"] as const) {
    const expected = era === "auto" ? "modern" : "legacy";

    it(`era ${era} negotiates ${expected} and reads the same surface`, async () => {
      const client = await createMcpHttpClient(URL_, { era, fetch: handlerFetch(endpoint) });
      try {
        expect(client.getProtocol()?.era).toBe(expected);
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

describe("createDualEraPostServer — modern wire", () => {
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

  it("marks tools/list, skills/list and skills/get private and uncached", async () => {
    for (const [method, params] of [
      ["tools/list", {}],
      ["skills/list", {}],
      ["skills/get", { uri: ENTRY.uri }],
    ] as const) {
      const { result } = await callModern(method, params);
      expect(result).toMatchObject({ resultType: "complete", ttlMs: 0, cacheScope: "private" });
    }
    expect((await callModern("skills/list")).result.skills).toEqual([ENTRY]);
    expect((await callModern("skills/get", { uri: ENTRY.uri })).result.skill).toEqual(ENTRY);
  });

  it("refuses an unsupported version with -32022 naming the supported ones", async () => {
    const { error } = await callModern("tools/list", {}, { version: "2099-01-01" });
    expect(error.code).toBe(-32022);
    expect(error.data.supported).toContain(MODERN_PROTOCOL_VERSION);
  });

  it("refuses an Mcp-Method header that disagrees with the body with -32020", async () => {
    const { error } = await callModern("tools/list", {}, { headerMethod: "prompts/list" });
    expect(error.code).toBe(-32020);
  });

  it("answers an unknown method with -32601 and an unknown tool with -32602", async () => {
    expect((await callModern("skills/nope")).error.code).toBe(ErrorCode.MethodNotFound);
    const unknownTool = await callModern("tools/call", { name: "nope" }, { name: "nope" });
    expect(unknownTool.error.code).toBe(ErrorCode.InvalidParams);
  });

  it("refuses skills/get without a uri with -32602", async () => {
    expect((await callModern("skills/get")).error.code).toBe(ErrorCode.InvalidParams);
  });

  it("answers an unknown resource with -32602 carrying the data on modern, -32002 on legacy", async () => {
    const uri = "skill://space/acme/other/other/SKILL.md";
    const modern = await callModern("resources/read", { uri }, { name: uri });
    expect(modern.error.code).toBe(ErrorCode.InvalidParams);
    expect(modern.error.data).toEqual({ uri });

    const legacy = await rpc(
      await endpoint(
        legacyRequest({ jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri } }),
      ),
    );
    expect(legacy.error.code).toBe(-32002);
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

describe("createDualEraPostServer — per-request surfaces", () => {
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

  it("serves each of two concurrent modern requests its own surface", async () => {
    const inFlight = endpointWith(
      tools,
      modernRequest("tools/call", { name: "held" }, { name: "held" }),
    );
    while (!held.release) await new Promise((r) => setTimeout(r, 5));
    const other = await rpc(await endpointWith([tools[0]!], modernRequest("tools/list")));
    expect(other.result.tools.map((t: { name: string }) => t.name)).toEqual(["echo"]);
    held.release();
    expect((await rpc(await inFlight)).result.content).toEqual([
      { type: "text", text: "released" },
    ]);
    const full = await rpc(await endpoint(modernRequest("tools/list")));
    expect(full.result.tools).toHaveLength(3);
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

describe("createDualEraPostServer — legacy wire", () => {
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
