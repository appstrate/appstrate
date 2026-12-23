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
 */

import type { ServerNotification } from "@modelcontextprotocol/server";
import type { AppstrateRequestExtra } from "./surface.ts";

export { serveDualEraPost, serveModernPost, untrustedOriginRefusal } from "./server.ts";
export type {
  AppstratePromptProvider,
  AppstrateRequestExtra,
  AppstrateResourceProvider,
  AppstrateSkillProvider,
  AppstrateTool,
  AppstrateToolDefinition,
} from "./surface.ts";
export type { DetailedTask, Task, TaskStore } from "@modelcontextprotocol/server/ext/tasks";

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

// The SDK's errors and types a provider or a host of this package throws and returns, so a
// consumer needs no dependency line of its own on the SDK.
export {
  DEFAULT_REQUEST_TIMEOUT_MSEC,
  ProtocolError,
  ProtocolErrorCode,
  ResourceNotFoundError,
} from "@modelcontextprotocol/server";
export type {
  CallToolResult,
  GetPromptResult,
  Implementation,
  Progress,
  Prompt,
  ReadResourceResult,
  Tool,
  ToolAnnotations,
} from "@modelcontextprotocol/server";

// MCP client factories, all on the v2 client SDK.
export {
  connectMcpClient,
  createMcpHttpClient,
  httpStatusOf,
  invalidResultOf,
  isMcpProtocolError,
  isRequestTimeout,
  jsonRpcErrorOf,
  stoppedOutcome,
  toolCallEnd,
  walkPages,
  wrapClient,
  type AppstrateMcpClient,
  type ListedSkillEntry,
  type ReceivedProgress,
} from "./client.ts";
export { headerParameters, type ExcludedTool } from "./tool-list.ts";

export { parseMcpPost, type McpPost } from "./streamable-post.ts";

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

// Credential material scrubbed from upstream-controlled text.
export { scrubSecretMaterial, truncateForScrub } from "./scrub-secrets.ts";

// Several connections of one integration: one tool per upstream tool, a `connection` selector.
export {
  CONNECTION_PARAM,
  connectionLabels,
  connectionSelectionMessage,
  declaresConnectionParam,
  withConnectionParam,
} from "./connection-param.ts";

// Identity of a listed tool definition (what an approval binds to).
export { toolDefinitionFingerprint } from "./tool-fingerprint.ts";

// The `fetch` an MCP client transport is given, built from a `(url, init)` sender.
export { mcpFetch, mcpMethodOf } from "./mcp-fetch.ts";

// Upstream-response metadata wire format — `_meta` key, header
// allowlist, and `UpstreamMeta` type shared by the platform's `api_call`
// serializer and the runner's parser (`readUpstreamMeta`, `@appstrate/runner-pi`). Hosted here so both sides agree without
// duplicating constants.
export {
  apiCallStatusLine,
  isRelayedResult,
  markRelayedResult,
  UPSTREAM_META_KEY,
  UPSTREAM_HEADER_ALLOWLIST,
  type UpstreamMeta,
} from "./upstream-meta.ts";

// Tool-descriptor `_meta` first-party keys — stripped from every untrusted
// descriptor (`sanitiseToolDescriptor`); `readToolIntegration` reads the
// integration tool an exposed descriptor serves.
export { readToolIntegration, TOOL_INTEGRATION_META_KEY } from "./tool-meta.ts";

// Agent launch prompt `_meta` — the agent's package id, space, icon, colour and integrations on `prompts/list`.
export {
  AGENT_PROMPT_META_KEY,
  readAgentPromptIntegration,
  readAgentPromptMeta,
  type AgentPromptIntegration,
  type AgentPromptMeta,
} from "./agent-prompt-meta.ts";
