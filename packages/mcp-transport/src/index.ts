// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * `@appstrate/mcp-transport` — Appstrate ↔ Model Context Protocol bridge.
 *
 * Thin adapter that bridges the Appstrate tool registry (whose tools carry
 * raw JSON Schema input descriptors and arbitrary async handlers) to the
 * official Model Context Protocol TypeScript SDK.
 *
 * Why a wrapper at all: Appstrate tool definitions ship JSON Schema (not
 * Zod) input shapes, and the SDK's high-level `McpServer.registerTool()`
 * only accepts Zod raw shapes — converting JSON Schema → Zod just to convert
 * it back to JSON Schema on the wire is wasteful. The low-level `Server`
 * lets us pass the descriptor through verbatim, which is what `tools/list`
 * carries anyway.
 *
 * The server half: `createMcpSurface` builds the era-neutral handler table
 * (`surface.ts`), `serveDualEraPost` serves it on both eras with the v2 SDK
 * (`dual-era.ts`), which `createInProcessPair` also connects to a client in
 * memory, and `createMcpServer` binds it to the v1 SDK (the 2025 `initialize`
 * handshake). The rest of the file re-exports the clients, the stateless POST
 * helpers and the wire constants shared by the sidecar, runtime-pi and the
 * platform.
 */

import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { z } from "zod";
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
  type Implementation,
  type ServerNotification,
} from "@modelcontextprotocol/sdk/types.js";
import {
  createMcpSurface,
  methodEntries,
  type McpMethod,
  type AppstrateRequestExtra,
  type AppstrateToolDefinition,
  type CreateMcpServerOptions,
} from "./surface.ts";

import { createServer } from "./dual-era.ts";

export { serveDualEraPost } from "./dual-era.ts";
export { isMcpToolName } from "./surface.ts";
export type {
  AppstratePromptProvider,
  AppstrateRequestExtra,
  AppstrateResourceProvider,
  AppstrateSkillProvider,
  AppstrateTool,
  AppstrateToolDefinition,
  CreateMcpServerOptions,
} from "./surface.ts";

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
 * `tools/list` and `tools/call`. The server is *not* yet connected to a
 * transport — the caller decides whether to wire it through
 * `InMemoryTransport`, stdio, or HTTP.
 *
 * Duplicate tool names throw eagerly (silent overrides hide adapter bugs
 * in whichever layer aggregates Appstrate's per-package registries).
 */
export function createMcpServer(
  tools: ReadonlyArray<AppstrateToolDefinition>,
  serverInfo: Implementation = DEFAULT_SERVER_INFO,
  options: CreateMcpServerOptions = {},
): Server {
  const surface = createMcpSurface(tools, options);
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

/** A client connected to an in-process server over a linked in-memory transport. */
export interface InProcessMcpPair {
  client: Client;
  /** Closes both ends. Idempotent. */
  close(): Promise<void>;
}

/**
 * {@link serveDualEraPost}'s server for `tools` and the providers, in-process, with a v2 SDK client
 * connected on its default `initialize` handshake: first-party tools, with no stdio hop.
 */
export async function createInProcessPair(
  tools: ReadonlyArray<AppstrateToolDefinition>,
  options: {
    serverInfo?: Implementation;
    clientInfo?: Implementation;
  } & CreateMcpServerOptions = {},
): Promise<InProcessMcpPair> {
  const { serverInfo, clientInfo, ...providers } = options;
  const server = createServer(tools, serverInfo ?? DEFAULT_SERVER_INFO, providers);
  const client = new Client(clientInfo ?? { name: "appstrate-mcp-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    async close() {
      await client.close();
      await server.close();
    },
  };
}

/** Fire-and-forget: a failed send (client gone) goes to `onError`, never fails the handler. */
export function notifyDetached(
  extra: AppstrateRequestExtra,
  notification: ServerNotification,
  onError: (err: unknown) => void,
): void {
  Promise.resolve()
    .then(() => extra.sendNotification(notification))
    .catch(onError);
}

// Re-export the SDK error primitives so callers don't need a second
// dependency line just to inspect error codes thrown by the server.
export { McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
export type {
  CallToolResult,
  GetPromptResult,
  Prompt,
  ReadResourceResult,
  Resource,
} from "@modelcontextprotocol/sdk/types.js";

// MCP client factories, all on the v2 client SDK.
export {
  connectMcpClient,
  createMcpHttpClient,
  createMcpSseClient,
  httpStatusOf,
  isMcpProtocolError,
  isRequestTimeout,
  jsonRpcErrorOf,
  wrapClient,
  type AppstrateMcpClient,
  type ListedSkillEntry,
} from "./client.ts";
export type { ExcludedTool } from "./tool-list.ts";

export {
  parseMcpPost,
  serveAuthenticatedStatelessPost,
  serveStatelessPost,
  type McpPost,
} from "./streamable-post.ts";

// Inline bounds of a resource's bytes in a tool or `resources/read` result,
// shared by the platform's file reads and the chat's `read_resource` tool.
export {
  RESOURCE_BLOB_MAX_BYTES,
  RESOURCE_OVERSIZED_NOTE,
  RESOURCE_TEXT_MAX_BYTES,
} from "./resource-limits.ts";

// Subprocess transport — spawn a third-party MCP server as a child
// process and speak newline-delimited JSON-RPC over stdio, for `connectMcpClient`.
export { SubprocessTransport } from "./transports/subprocess.ts";

// Tool descriptor sanitisation — strip hidden Unicode, cap field
// lengths, defeat Full-Schema Poisoning before any third-party tool
// descriptor reaches the agent's LLM.
export {
  isHiddenCodePoint,
  sanitiseTextField,
  sanitiseToolDescriptor,
  stripReservedResultMeta,
  MAX_TOOL_DESCRIPTION_BYTES,
  MAX_PARAMETER_DESCRIPTION_BYTES,
  MAX_SCHEMA_SERIALISED_BYTES,
  TOOL_DESCRIPTOR_REDUCTIONS,
  type ToolDescriptorReduction,
} from "./sanitize.ts";

// Tool exposure — which upstream tools an integration exposes to the agent, and the descriptor
// the model sees under the exposed name, stamped with the integration tool it exposes. Shared by
// the sidecar's McpHost and the CLI.
export { exposeTool, toolExclusion, withToolIntegration } from "./tool-exposure.ts";

// Identity of a listed tool definition (what an approval binds to).
export { toolDefinitionFingerprint } from "./tool-fingerprint.ts";

// The `fetch` an MCP client transport is given, built from a `(url, init)` sender.
export { isMcpOperationExchange, mcpFetch } from "./mcp-fetch.ts";

// Upstream-response metadata wire format — `_meta` key, header
// allowlist, and `UpstreamMeta` type shared by the sidecar serializer
// and the runtime-pi parser. Hosted here so both sides agree without
// duplicating constants.
export {
  API_CALL_ERROR_META_KEY,
  apiCallStatusLine,
  isRelayedResult,
  markRelayedResult,
  UPSTREAM_META_KEY,
  UPSTREAM_HEADER_ALLOWLIST,
  type ApiCallErrorMeta,
  type UpstreamMeta,
} from "./upstream-meta.ts";

// Tool-descriptor `_meta` capability markers — let the agent runtime route
// the api_call / api_upload tools by an explicit marker rather than the
// tool name. Shared so the sidecar (stamps them) and runtime-pi (reads
// them) agree on the key strings.
export {
  API_CALL_TOOL_META_KEY,
  API_UPLOAD_TOOL_META_KEY,
  isApiCallTool,
  isApiUploadTool,
  readApiCallToolKey,
  readApiUploadSiblingKey,
  readToolIntegration,
  TOOL_INTEGRATION_META_KEY,
  type ApiCallToolMeta,
  type ApiUploadToolMeta,
} from "./tool-meta.ts";

// Agent launch prompt `_meta` — the agent's package id, space, icon, colour and integrations on `prompts/list`.
export {
  AGENT_PROMPT_META_KEY,
  readAgentPromptIntegration,
  readAgentPromptMeta,
  type AgentPromptIntegration,
  type AgentPromptMeta,
} from "./agent-prompt-meta.ts";
