// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * The 2025 leg's view of a tool. Since MCP 2026-07-28 (SEP-2106) a tool's `outputSchema` may be
 * any JSON Schema and its `structuredContent` any JSON value; MCP 2025-06-18 and 2025-11-25
 * require an `object` root for both, and their clients reject a whole `tools/list` holding one
 * tool that breaks the rule. A 2025 leg therefore advertises a schema that wire cannot carry as
 * `{type: "object", properties: {result: <schema>}, required: ["result"]}` and sends that tool's
 * `structuredContent` as `{result: <value>}`, as the v2 SDK's 2025 codec and the official C# SDK
 * do. The 2026-07-28 leg serves descriptors and results verbatim.
 *
 * {@link createMcpServer} is the one 2025 binding of a surface, on the v1 SDK: the platform's
 * run-tools server, the in-process pair and the 2025 leg of `serveDualEraPost` all serve through it.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { z } from "zod";
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
  type CallToolResult,
  type Implementation,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import {
  createMcpSurface,
  methodEntries,
  type AppstrateTool,
  type AppstrateToolDefinition,
  type CreateMcpServerOptions,
  type McpMethod,
  type McpSurface,
} from "./surface.ts";

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Whether the 2025 wire carries `schema` as a tool's `outputSchema`: what the v1 SDK's
 * `ToolSchema` accepts (the stricter of the two 2025 parsers — the v2 SDK's 2025 wire takes any
 * JSON value as a property schema): `type` the string `"object"`, `properties` absent or a record
 * of schema objects, `required` absent or a list of strings.
 */
function isLegacyOutputSchema(schema: Record<string, unknown>): boolean {
  const { type, properties, required } = schema;
  return (
    type === "object" &&
    (properties === undefined ||
      (isPlainObject(properties) &&
        Object.values(properties).every(
          (property) => typeof property === "object" && property !== null,
        ))) &&
    (required === undefined ||
      (Array.isArray(required) && required.every((name) => typeof name === "string")))
  );
}

/** Keywords whose value is instance data, never a subschema: a `$ref` inside is a literal. */
const DATA_KEYWORDS = new Set(["const", "enum", "default", "examples"]);
/** Keywords whose value maps author-chosen names to subschemas. */
const NAME_MAP_KEYWORDS = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
  "dependencies",
]);
const RESULT_POINTER = "#/properties/result";

/** A fragment-only `$id` (`#item`, draft-07's anchor) keeps the document's base. */
const setsBase = (id: unknown) =>
  id !== undefined && !(typeof id === "string" && id.startsWith("#"));

/**
 * `node` moved under `/properties/result`: same-document pointers (`#`, `#/…`) are rebased,
 * except below an `$id` that sets a base of its own, where they resolve against it.
 */
function rebaseRefs(node: unknown, inNameMap: boolean): unknown {
  if (Array.isArray(node)) return node.map((item) => rebaseRefs(item, false));
  if (!isPlainObject(node)) return node;
  if (!inNameMap && setsBase(node.$id)) return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (inNameMap) out[key] = rebaseRefs(value, false);
    else if ((key === "$ref" || key === "$dynamicRef") && typeof value === "string") {
      out[key] =
        value === "#"
          ? RESULT_POINTER
          : value.startsWith("#/")
            ? RESULT_POINTER + value.slice(1)
            : value;
    } else if (DATA_KEYWORDS.has(key)) out[key] = value;
    else out[key] = rebaseRefs(value, NAME_MAP_KEYWORDS.has(key));
  }
  return out;
}

function wrapOutputSchema(schema: Record<string, unknown>): NonNullable<Tool["outputSchema"]> {
  return {
    ...(typeof schema.$schema === "string" ? { $schema: schema.$schema } : {}),
    type: "object",
    properties: { result: rebaseRefs(schema, false) as object },
    required: ["result"],
  };
}

/** Whether the 2025 leg wraps the tool's schema, and so its `structuredContent`. */
const isWrapped = (tool: AppstrateTool) =>
  tool.outputSchema !== undefined && !isLegacyOutputSchema(tool.outputSchema);

/** The descriptor a 2025 client is shown. */
function legacyTool(tool: AppstrateTool): Tool {
  return isWrapped(tool)
    ? { ...tool, outputSchema: wrapOutputSchema(tool.outputSchema!) }
    : (tool as Tool);
}

/**
 * The result a 2025 client is sent: `structuredContent` wrapped when the tool's schema was, or
 * when it is not an object (a tool declaring no schema may still return an array), else as is.
 * A result relayed from a 2026-07-28 server may carry any JSON value there, whatever its type says.
 */
function legacyResult(result: CallToolResult, schemaWrapped: boolean): CallToolResult {
  const value: unknown = result.structuredContent;
  if (value === undefined || (!schemaWrapped && isPlainObject(value))) return result;
  return { ...result, structuredContent: { result: value } };
}

/** `surface` as its 2025 leg serves it: `tools/list` and `tools/call` translated, the rest as is. */
function legacyEraSurface(surface: McpSurface): McpSurface {
  const { "tools/list": list, "tools/call": call } = surface.methods;
  const wrapped = new Set([...surface.tools.values()].filter(isWrapped).map((tool) => tool.name));
  return {
    ...surface,
    methods: {
      ...surface.methods,
      "tools/list": async (params, extra) => {
        const listed = await list(params, extra);
        return { ...listed, tools: listed.tools.map(legacyTool) };
      },
      "tools/call": async (params, extra) =>
        legacyResult(await call(params, extra), wrapped.has(params.name)),
    },
  };
}

// `skills/*` are extension methods the SDK has no request schema for.
const SkillsListRequestSchema = z.object({
  method: z.literal("skills/list"),
  params: z.looseObject({}).optional(),
});
const SkillsGetRequestSchema = z.object({
  method: z.literal("skills/get"),
  params: z.looseObject({ uri: z.unknown().optional() }).optional(),
});

/** The v1 SDK routes a request by the `method` literal of the schema it is registered with. */
const REQUEST_SCHEMAS = {
  "tools/list": ListToolsRequestSchema,
  "tools/call": CallToolRequestSchema,
  "resources/list": ListResourcesRequestSchema,
  "resources/read": ReadResourceRequestSchema,
  "prompts/list": ListPromptsRequestSchema,
  "prompts/get": GetPromptRequestSchema,
  "skills/list": SkillsListRequestSchema,
  "skills/get": SkillsGetRequestSchema,
} satisfies Record<McpMethod, unknown>;

const DEFAULT_SERVER_INFO: Implementation = {
  name: "appstrate-mcp-server",
  version: "0.0.0",
};

/**
 * Build an MCP `Server` that exposes the supplied tool definitions via
 * `tools/list` and `tools/call`, on the 2025 wire ({@link legacyEraSurface}). The
 * server is *not* yet connected to a transport — the caller decides whether to
 * wire it through `InMemoryTransport`, stdio, or HTTP.
 *
 * Duplicate tool names throw eagerly (silent overrides hide adapter bugs
 * in whichever layer aggregates Appstrate's per-package registries).
 */
export function createMcpServer(
  tools: ReadonlyArray<AppstrateToolDefinition>,
  serverInfo: Implementation = DEFAULT_SERVER_INFO,
  options: CreateMcpServerOptions = {},
): Server {
  const surface = legacyEraSurface(createMcpSurface(tools, options));
  const server = new Server(serverInfo, {
    capabilities: surface.capabilities,
    instructions: surface.instructions,
  });

  for (const [method, handler] of methodEntries(surface)) {
    server.setRequestHandler(REQUEST_SCHEMAS[method], (request, extra) =>
      handler(request.params ?? {}, extra),
    );
  }

  return server;
}
