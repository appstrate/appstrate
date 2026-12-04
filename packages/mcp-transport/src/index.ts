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
 * (`surface.ts`), `createMcpServer` binds it to the v1 SDK (the 2025
 * `initialize` handshake), and `createInProcessPair` connects such a server to
 * a client over `InMemoryTransport`. The rest of the file re-exports the HTTP
 * client, the stateless POST helpers and the wire constants shared by the
 * sidecar, runtime-pi and the platform.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  McpError as V1McpError,
  ReadResourceRequestSchema,
  type Implementation,
} from "@modelcontextprotocol/sdk/types.js";
import { McpSurfaceError } from "./errors.ts";
import type { WireProgressNotification } from "./wire-types.ts";
import {
  createMcpSurface,
  methodEntries,
  type McpMethod,
  type AppstratePromptProvider,
  type AppstrateRequestExtra,
  type AppstrateResourceProvider,
  type AppstrateSkillProvider,
  type AppstrateToolDefinition,
  type CreateMcpServerOptions,
} from "./surface.ts";

export { createMcpSurface, isMcpToolName } from "./surface.ts";
export { MCP_ERROR_CODE, McpSurfaceError } from "./errors.ts";
export type { WireProgressNotification } from "./wire-types.ts";
export type {
  AppstratePromptProvider,
  AppstrateRequestExtra,
  AppstrateResourceProvider,
  AppstrateSkillProvider,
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
      handler(request.params ?? {}, {
        signal: extra.signal,
        _meta: extra._meta,
        sendNotification: (notification) => extra.sendNotification(notification),
      }).catch((err: unknown) => {
        throw err instanceof McpSurfaceError
          ? new V1McpError(err.code, err.message, err.data)
          : err;
      }),
    );
  }

  return server;
}

/** A connected `(server, client)` pair sharing an in-memory transport. */
export interface InProcessMcpPair {
  server: Server;
  client: Client;
  /** Closes both transports. Idempotent. */
  close(): Promise<void>;
}

/**
 * Build a server-and-client pair already bridged by
 * `InMemoryTransport.createLinkedPair()`.
 *
 * Use this for first-party tools where the subprocess hop a stdio
 * transport implies has no payoff: same Bun process on both sides, no
 * isolation boundary worth crossing, but full MCP wire-format compliance
 * so swapping to `StdioClientTransport` for third-party MCP servers is a
 * one-line change.
 */
export async function createInProcessPair(
  tools: ReadonlyArray<AppstrateToolDefinition>,
  options: {
    serverInfo?: Implementation;
    clientInfo?: Implementation;
    /**
     * Optional resource provider — when supplied, the server advertises
     * the `resources` capability and answers `resources/list` /
     * `resources/read` through the provider's hooks. Forwarded verbatim
     * to {@link createMcpServer}.
     */
    resources?: AppstrateResourceProvider;
    /** Optional prompt provider, forwarded verbatim to {@link createMcpServer}. */
    prompts?: AppstratePromptProvider;
    /** Optional skill provider, forwarded verbatim to {@link createMcpServer}. */
    skills?: AppstrateSkillProvider;
  } = {},
): Promise<InProcessMcpPair> {
  const server = createMcpServer(tools, options.serverInfo, {
    ...(options.resources ? { resources: options.resources } : {}),
    ...(options.prompts ? { prompts: options.prompts } : {}),
    ...(options.skills ? { skills: options.skills } : {}),
  });
  const client = new Client(
    options.clientInfo ?? { name: "appstrate-mcp-client", version: "0.0.0" },
  );

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  return {
    server,
    client,
    async close() {
      // `client.close()` shuts the protocol down on its side; the server's
      // transport closes via the linked pair's `onclose` propagation.
      await client.close();
      await server.close();
    },
  };
}

/** Fire-and-forget: a failed send (client gone) goes to `onError`, never fails the handler. */
export function notifyDetached(
  extra: AppstrateRequestExtra,
  notification: WireProgressNotification,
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
  Tool,
} from "@modelcontextprotocol/sdk/types.js";

// MCP client factories. Every HTTP client speaks both protocol eras
// (2026-07-28 stateless, and the 2025 `initialize` handshake); the
// in-process pair above stays on the v1 SDK.
export {
  createMcpHttpClient,
  httpStatusOf,
  isMcpProtocolError,
  isRequestTimeout,
  jsonRpcErrorOf,
  wrapClient,
  type AppstrateMcpClient,
  type ListedSkillEntry,
} from "./client.ts";

export {
  createStatelessTransport,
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
// process and speak newline-delimited JSON-RPC over stdio. Compatible
// with the SDK's Transport interface so the same `Client` works against
// http or subprocess servers without refactor.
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
export { boundResourceResponse } from "./resource-response.ts";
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
