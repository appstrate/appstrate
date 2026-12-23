// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * The era-neutral half of an Appstrate MCP server: tool and provider types,
 * registration checks and one async handler per MCP method, which `createServer` (`server.ts`)
 * registers on the v2 SDK server.
 */

import type { SkillEntry } from "@appstrate/core/skill-uri";
import {
  ProtocolError,
  ProtocolErrorCode,
  type CallToolResult,
  type GetPromptResult,
  type Prompt,
  type ReadResourceResult,
  type Resource,
  type ServerNotification,
  type Tool,
} from "@modelcontextprotocol/server";
import type { TaskStore, TaskToolResult } from "@modelcontextprotocol/server/ext/tasks";
import { compileOutputSchema, type CompiledOutputSchema } from "./output-schema-compiler.ts";

/** What a handler may read from the request it serves, mapped from the SDK's request context. */
export interface AppstrateRequestExtra {
  /** Aborted when the client cancels the request or disconnects. */
  signal: AbortSignal;
  /** The request's `_meta` (`progressToken`, and the client's own keys). */
  _meta?: { progressToken?: string | number; [key: string]: unknown };
  sendNotification: (notification: ServerNotification) => Promise<void>;
  /**
   * A `tools/call` only: has the server's task store make `context` a task, whose handle the
   * handler returns in place of its result. Absent when the request does not declare the Tasks
   * extension or the server serves none.
   */
  createTask?: (context: Record<string, unknown>) => Promise<TaskToolResult>;
}

/**
 * Handler for a single Appstrate tool. Receives the call's arguments (they are
 * not validated against `inputSchema` automatically — the handler must `.parse()`
 * if it needs strict checking) and the request's {@link AppstrateRequestExtra}
 * so handlers that care about cancellation or progress can opt in.
 *
 * Thrown errors become JSON-RPC `InternalError` responses; tool-level
 * errors that the model should still see should be returned as
 * `{ content: [...], isError: true }` instead of being thrown.
 */
type AppstrateToolHandler = (
  args: Record<string, unknown>,
  extra: AppstrateRequestExtra,
) => Promise<CallToolResult>;

/**
 * A tool descriptor in the era-neutral model of MCP 2026-07-28 (SEP-2106): its `outputSchema`
 * may be any JSON Schema object, not only an `object`-typed root.
 */
export type AppstrateTool = Omit<Tool, "outputSchema"> & { outputSchema?: Record<string, unknown> };

export interface AppstrateToolDefinition {
  /** The descriptor as `tools/list` carries it on the 2026-07-28 wire. */
  descriptor: AppstrateTool;
  handler: AppstrateToolHandler;
}

// MCP `Tool.name` must be a non-empty string. The spec doesn't pin a
// regex, but every reference implementation we've audited rejects names
// containing whitespace or control characters, and they would round-trip
// poorly through any client that surfaces the name in a generated symbol.
const TOOL_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/;

function isMcpToolName(name: string): boolean {
  return TOOL_NAME_PATTERN.test(name);
}

function validateDescriptor(descriptor: AppstrateTool): void {
  if (typeof descriptor.name !== "string" || !isMcpToolName(descriptor.name)) {
    throw new Error(
      `MCP server: tool name must match ${TOOL_NAME_PATTERN} (got '${String(descriptor.name)}')`,
    );
  }
  // MCP spec (2025-06-18+) requires `inputSchema` to be a JSON-Schema
  // object whose root type is `"object"`. The SDK does not enforce this
  // at registration time — a malformed schema would only surface during
  // a `tools/call` arg validation failure or, worse, succeed silently if
  // the LLM happens to send a matching shape. Catch it eagerly.
  const schema = descriptor.inputSchema as Record<string, unknown> | undefined;
  if (!schema || typeof schema !== "object" || schema.type !== "object") {
    throw new Error(
      `MCP server: tool '${descriptor.name}' must declare inputSchema with { type: "object" }`,
    );
  }
}

/**
 * Resource provider hooks. Pass `resources` to expose `resources/list` and
 * `resources/read`.
 *
 * - `list()` is called whenever the client invokes `resources/list`. It
 *   returns the *currently* enumerable resources — the agent never
 *   sees ephemeral `resource_link` blocks here per spec, so blob caches
 *   typically return `[]` and rely on `resource_link` from tool results.
 * - `read(uri, extra)` is called for `resources/read`. Return one or
 *   more `contents` blocks — never silently empty. Throw a
 *   `ResourceNotFoundError` for an unknown resource and a `ProtocolError` with
 *   `ProtocolErrorCode.InvalidParams` (-32602) for a malformed URI.
 */
export interface AppstrateResourceProvider {
  list?: (extra: AppstrateRequestExtra) => Promise<Resource[]> | Resource[];
  read: (
    uri: string,
    extra: AppstrateRequestExtra,
  ) => Promise<ReadResourceResult> | ReadResourceResult;
}

/**
 * Prompt provider hooks. Pass `prompts` to expose `prompts/list` and
 * `prompts/get`.
 *
 * - `list(extra)` returns the prompts the caller may use right now.
 * - `get(name, args, extra)` renders one. Throw a `ProtocolError` with
 *   `ProtocolErrorCode.InvalidParams` (-32602) for a name `list` would not return
 *   (MCP 2025-11-25, "Invalid prompt name").
 */
export interface AppstratePromptProvider {
  list: (extra: AppstrateRequestExtra) => Promise<Prompt[]> | Prompt[];
  get: (
    name: string,
    args: Record<string, string>,
    extra: AppstrateRequestExtra,
  ) => Promise<GetPromptResult> | GetPromptResult;
}

/** The MCP Skills extension identifier (SEP-2640). */
const SKILLS_EXTENSION_ID = "io.modelcontextprotocol/skills";

/**
 * Skill provider hooks (SEP-2640). Pass `skills` with `resources` to
 * declare the `io.modelcontextprotocol/skills` extension and answer `skills/list` / `skills/get`; the skill files
 * themselves are read through the resource provider.
 *
 * - `list(extra)` returns the skills the caller may read.
 * - `get(uri, extra)` returns the entry whose `SKILL.md` is `uri`, listed or
 *   not. Throw a `ProtocolError` with `ProtocolErrorCode.InvalidParams` (-32602) for a URI
 *   that names no skill the caller may read.
 */
export interface AppstrateSkillProvider {
  list: (extra: AppstrateRequestExtra) => Promise<SkillEntry[]> | SkillEntry[];
  get: (uri: string, extra: AppstrateRequestExtra) => Promise<SkillEntry> | SkillEntry;
}

export interface McpServerOptions {
  /** Resource provider — when omitted, no `resources/*` capability is advertised. */
  resources?: AppstrateResourceProvider;
  /** Skill provider — requires `resources`; when omitted, the skills extension is not declared. */
  skills?: AppstrateSkillProvider;
  /** Prompt provider — when omitted, no `prompts/*` capability is advertised. */
  prompts?: AppstratePromptProvider;
  /**
   * Task store: when given, a 2026-07-28 server declares `io.modelcontextprotocol/tasks`, answers
   * `tasks/get`, `tasks/update` and `tasks/cancel` from it, and gives a tool
   * `AppstrateRequestExtra.createTask`. It is built for one caller, so it decides itself what that
   * caller may reach: `undefined` or `false` for a task it may not.
   */
  tasks?: TaskStore;
  /**
   * Server `instructions` returned by `initialize` and `server/discover`. MCP clients
   * (Claude Code, Cursor, VSCode, Goose) inject this into the system prompt
   * before the model sees any tool schema — the canonical place for
   * cross-cutting guidance a single tool description can't carry. Keep it to
   * what the tool/operation schemas can't say; don't restate them.
   */
  instructions?: string;
}

/** Compiled once per schema object: a surface is built per request, its tools' schemas are not. */
const compiledOutputs = new WeakMap<object, CompiledOutputSchema>();

function compiledOutput(schema: Record<string, unknown>): CompiledOutputSchema {
  let compiled = compiledOutputs.get(schema);
  if (!compiled) {
    compiled = compileOutputSchema(schema);
    compiledOutputs.set(schema, compiled);
  }
  return compiled;
}

/**
 * A tool's successful result must match its `outputSchema` (MCP 2025-06-18). A mismatch is a
 * server bug: a JSON-RPC internal error, never a tool result the model could take for an outcome.
 * Era-neutral: the tool's own schema and value, before a 2025 wire wraps either (`null` is a value).
 */
function assertToolOutput(
  name: string,
  compiled: CompiledOutputSchema,
  result: CallToolResult,
): void {
  if (!compiled.ok) {
    throw new ProtocolError(
      ProtocolErrorCode.InternalError,
      `Tool ${name} declares an outputSchema that does not compile: ${compiled.error}`,
    );
  }
  if (result.structuredContent === undefined) {
    throw new ProtocolError(
      ProtocolErrorCode.InternalError,
      `Tool ${name} declares an outputSchema but returned no structuredContent`,
    );
  }
  const verdict = compiled.validate(result.structuredContent);
  if (!verdict.valid) {
    throw new ProtocolError(
      ProtocolErrorCode.InternalError,
      `Tool ${name} returned structuredContent outside its outputSchema: ${verdict.errorMessage}`,
    );
  }
}

/** Whether a handler answered with a task handle (`createTask`) rather than a tool result. */
const isTaskHandle = (result: CallToolResult): result is TaskToolResult =>
  (result as { resultType?: unknown }).resultType === "task";

/** Params and result of each MCP method the surface serves. */
interface McpMethods {
  "tools/list": { params: unknown; result: { tools: AppstrateTool[] } };
  "tools/call": {
    params: { name: string; arguments?: Record<string, unknown> };
    result: CallToolResult;
  };
  "resources/list": { params: unknown; result: { resources: Resource[] } };
  "resources/read": { params: { uri: string }; result: ReadResourceResult };
  "prompts/list": { params: unknown; result: { prompts: Prompt[] } };
  "prompts/get": {
    params: { name: string; arguments?: Record<string, string> };
    result: GetPromptResult;
  };
  "skills/list": { params: unknown; result: { skills: SkillEntry[] } };
  /** `uri` is the raw request parameter: a missing or empty one is refused by the handler. */
  "skills/get": { params: { uri?: unknown }; result: { skill: SkillEntry } };
}

export type McpMethod = keyof McpMethods;

type McpMethodHandler<M extends McpMethod> = (
  params: McpMethods[M]["params"],
  extra: AppstrateRequestExtra,
) => Promise<McpMethods[M]["result"]>;

/** One handler per method: the tool methods always, the others only when their provider was given. */
type McpMethodHandlers = { [M in "tools/list" | "tools/call"]: McpMethodHandler<M> } & {
  [M in Exclude<McpMethod, "tools/list" | "tools/call">]?: McpMethodHandler<M>;
};

/**
 * One Appstrate MCP server, independent of the era that serves it. A binding
 * registers exactly the methods in `methods`, which match the capabilities.
 */
export interface McpSurface {
  capabilities: Record<string, unknown>;
  instructions: string | undefined;
  /** The registered descriptors by name, as the 2026-07-28 wire lists them. */
  tools: ReadonlyMap<string, AppstrateTool>;
  methods: McpMethodHandlers;
}

/**
 * The handlers of a surface as `(method, handler)` pairs, for a binding to register in a loop.
 * The handler takes the params the binding's SDK parsed for that method against the shape
 * `McpMethods` declares, so its params are `unknown` here.
 */
export function methodEntries(
  surface: McpSurface,
): [McpMethod, (params: unknown, extra: AppstrateRequestExtra) => Promise<object>][] {
  return Object.entries(surface.methods) as ReturnType<typeof methodEntries>;
}

/**
 * Validate the registrations and build the surface. Duplicate tool names throw
 * eagerly (silent overrides hide adapter bugs in whichever layer aggregates
 * Appstrate's per-package registries).
 */
export function createMcpSurface(
  tools: ReadonlyArray<AppstrateToolDefinition>,
  options: McpServerOptions,
): McpSurface {
  const registry = new Map<string, AppstrateToolDefinition>();
  for (const tool of tools) {
    validateDescriptor(tool.descriptor);
    if (registry.has(tool.descriptor.name)) {
      throw new Error(`MCP server: duplicate tool registration for '${tool.descriptor.name}'`);
    }
    registry.set(tool.descriptor.name, tool);
  }

  if (options.skills && !options.resources) {
    throw new Error("MCP server: the skills extension requires a resource provider");
  }

  const capabilities: Record<string, unknown> = { tools: { listChanged: false } };
  if (options.resources) {
    capabilities.resources = { listChanged: false, subscribe: false };
  }
  if (options.skills) {
    capabilities.extensions = { [SKILLS_EXTENSION_ID]: {} };
  }
  if (options.prompts) {
    capabilities.prompts = { listChanged: false };
  }

  const methods: McpMethodHandlers = {
    "tools/list": async () => ({ tools: [...registry.values()].map((t) => t.descriptor) }),
    "tools/call": async ({ name, arguments: args }, extra) => {
      const reg = registry.get(name);
      if (!reg) {
        // Per the MCP spec, an unknown tool in `tools/call` is a protocol
        // error -32602 (Invalid params) — the spec's canonical example is
        // `Unknown tool: invalid_tool_name`. The method (`tools/call`)
        // itself exists; it is the `name` parameter that is invalid, so
        // MethodNotFound (-32601) would mislabel it.
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Unknown tool: ${name}`);
      }
      const result = await reg.handler(args ?? {}, extra);
      if (isTaskHandle(result)) {
        // The tool has no result yet: the task's own, once completed, is what `outputSchema`
        // describes.
        if (extra.createTask) return result;
        throw new ProtocolError(
          ProtocolErrorCode.InternalError,
          `Tool ${name} answered with a task to a request that takes none`,
        );
      }
      const schema = reg.descriptor.outputSchema;
      if (schema && !result.isError) {
        assertToolOutput(name, compiledOutput(schema), result);
      }
      return result;
    },
  };

  const { resources, prompts, skills } = options;
  if (resources) {
    methods["resources/list"] = async (_params, extra) => ({
      resources: (await resources.list?.(extra)) ?? [],
    });
    methods["resources/read"] = async ({ uri }, extra) => resources.read(uri, extra);
  }
  if (prompts) {
    methods["prompts/list"] = async (_params, extra) => ({ prompts: await prompts.list(extra) });
    methods["prompts/get"] = async ({ name, arguments: args }, extra) =>
      prompts.get(name, args ?? {}, extra);
  }
  if (skills) {
    methods["skills/list"] = async (_params, extra) => ({ skills: await skills.list(extra) });
    methods["skills/get"] = async ({ uri }, extra) => {
      if (typeof uri !== "string" || uri === "") {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, "skills/get requires a `uri`");
      }
      return { skill: await skills.get(uri, extra) };
    };
  }

  return {
    capabilities,
    instructions: options.instructions,
    tools: new Map([...registry].map(([name, tool]) => [name, tool.descriptor])),
    methods,
  };
}
