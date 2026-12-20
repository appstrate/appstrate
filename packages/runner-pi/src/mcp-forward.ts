// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * Adapters for a Pi tool that forwards to an MCP server: the CLI's remote MCP
 * tools.
 */

import { assistantVisibleMcpResult, mirrorStructuredContent } from "@appstrate/core/mcp-result";
import {
  readToolIntegration,
  type AppstrateMcpClient,
  type AppstrateTool,
  type CallToolResult,
} from "@appstrate/mcp-transport";
import { piToolResultOrThrow, type PiToolContent, type PiToolResult } from "./pi-tool-result.ts";
import { unsafeSchema, type ExtensionFactory } from "./pi-sdk.ts";
import { spillResourcesToWorkspace } from "./resource-spill.ts";
import type { RuntimeEventEmitter } from "./runtime-event.ts";
import { registerIntegrationTool, type ToolPresenter } from "./tool-integration.ts";

/**
 * How {@link mcpContentToPi} renders the blocks Pi has no slot for. Pi tool
 * results carry only `text` and `image` blocks; MCP also returns `resource_link`
 * and inline `resource` blocks.
 */
interface McpContentPolicy {
  /** `inline`: an image block reaches the model as an image. `pointer`: as `[image <mime>]` text. */
  images: "inline" | "pointer";
  /**
   * `pointer`: a resource becomes `[resource <uri>…]` text, so the model still sees the URI and
   * can read it through `resources/read`; an unknown block type is named. `payload`: any block
   * other than text or an inline image is the block itself through `serialize`, except a binary
   * resource, which is omitted.
   */
  resources: "pointer" | "payload";
  /** A text block's text, as the model sees it. Default: verbatim. */
  text?: (text: string) => string;
  /** The text of a block rendered as `payload`. Default: `JSON.stringify`. */
  serialize?: (block: McpContentBlock) => string;
}

type McpContentBlock = CallToolResult["content"][number];

/** Adapt MCP content blocks to Pi's text and image blocks, per `policy`. */
export function mcpContentToPi(
  content: readonly McpContentBlock[],
  policy: McpContentPolicy & { images: "pointer" },
): Extract<PiToolContent, { type: "text" }>[];
export function mcpContentToPi(
  content: readonly McpContentBlock[],
  policy: McpContentPolicy,
): PiToolContent[];
export function mcpContentToPi(
  content: readonly McpContentBlock[],
  policy: McpContentPolicy,
): PiToolContent[] {
  const serialize = policy.serialize ?? ((block) => JSON.stringify(block));
  return content.map((c): PiToolContent => {
    if (c.type === "text")
      return { type: "text", text: policy.text ? policy.text(c.text) : c.text };
    if (c.type === "image") {
      return policy.images === "inline"
        ? { type: "image", data: c.data, mimeType: c.mimeType }
        : { type: "text", text: `[image ${c.mimeType ?? ""}]` };
    }
    if (policy.resources === "payload") {
      const inner: unknown = c.type === "resource" ? c.resource : undefined;
      return {
        type: "text",
        text:
          inner && typeof inner === "object" && "blob" in inner
            ? "[binary resource omitted]"
            : serialize(c),
      };
    }
    if (c.type === "resource_link") {
      return { type: "text", text: `[resource ${c.uri}${c.name ? ` (${c.name})` : ""}]` };
    }
    if (c.type === "resource") {
      const inner = c.resource;
      return {
        type: "text",
        text: `[resource ${inner.uri}${"text" in inner && inner.text ? `\n${inner.text}` : ""}]`,
      };
    }
    return { type: "text", text: `[unknown content type: ${(c as { type: string }).type}]` };
  });
}

/**
 * Adapt an MCP `CallToolResult` into Pi's `AgentToolResult` shape: images
 * inline, resources as text pointers ({@link mcpContentToPi}).
 *
 * Structured data: the MCP `structuredContent` is forwarded as Pi's
 * `details`. Be aware of what that does and does not buy — per the Pi
 * SDK, `AgentToolResult.details` is "arbitrary structured details for
 * logs or UI rendering"; the pi-ai providers serialize ONLY the
 * text/image `content` blocks into the LLM request, so nothing placed
 * in `details` ever reaches the model. Any data the model must see
 * (e.g. api_call's upstream status) must be rendered into a text block
 * by the caller — that is why the api_call response shaper keeps its
 * `[api_call status=…]` prefix and JSON-descriptor text block.
 *
 * Failure: an `isError: true` result throws through
 * {@link piToolResultOrThrow}, so Pi flags the call as failed.
 */
export function callToolResultToPi(result: CallToolResult): PiToolResult {
  return piToolResultOrThrow({
    content: mcpContentToPi(result.content, { images: "inline", resources: "pointer" }),
    details: result.structuredContent,
    isError: result.isError === true,
  });
}

/** What one call sends: its arguments and how its result is finished, or an error it ends with. */
export type McpToolCallPlan =
  | {
      args: Record<string, unknown>;
      /** Default: resources spilled to the workspace, then {@link callToolResultToPi}. */
      finish?: (
        result: CallToolResult,
        toolCallId: string,
        signal?: AbortSignal,
      ) => Promise<PiToolResult>;
    }
  | { error: string };

/** {@link AppstrateMcpClient.callTool}, told which of the model's calls it serves. */
type ForwardedCallTool = (
  args: Parameters<AppstrateMcpClient["callTool"]>[0],
  options?: Parameters<AppstrateMcpClient["callTool"]>[1] & { toolCallId?: string },
) => Promise<CallToolResult>;

export interface McpToolForwardOptions {
  mcp: { callTool: ForwardedCallTool } & Pick<AppstrateMcpClient, "readResource">;
  /** The descriptor the model sees; its host-stamped integration tool is recorded. */
  tool: AppstrateTool;
  /** The name called on the server. Default: `tool.name`. */
  upstreamName?: string;
  runId: string;
  /** Workspace root resources spill under. */
  workspace: string;
  emit: RuntimeEventEmitter;
  /** Adapts a call's arguments and result. Default: forwarded verbatim. */
  plan?: (args: Record<string, unknown>, signal?: AbortSignal) => Promise<McpToolCallPlan>;
  /** How a call is shown in the transcript. */
  present?: ToolPresenter;
}

/**
 * A Pi tool forwarding each call to an MCP client, between `integration_tool.called` and
 * `integration_tool.completed` events.
 */
export function mcpToolForwardFactory(opts: McpToolForwardOptions): ExtensionFactory {
  const { mcp, tool, runId, emit } = opts;
  return (pi) => {
    registerIntegrationTool(
      pi,
      readToolIntegration(tool),
      {
        name: tool.name,
        label: tool.name,
        description: tool.description ?? `Integration tool: ${tool.name}`,
        parameters: unsafeSchema<Record<string, unknown>>(tool.inputSchema),
        async execute(toolCallId, params, signal) {
          const startedAt = Date.now();
          const event = { runId, tool: tool.name, toolCallId };
          emit({ type: "integration_tool.called", ...event, timestamp: startedAt });
          const completed = (isError: boolean) =>
            emit({
              type: "integration_tool.completed",
              ...event,
              durationMs: Date.now() - startedAt,
              isError,
              timestamp: Date.now(),
            });
          const args = (params as Record<string, unknown>) ?? {};
          const outcome = await (async () => {
            const call = opts.plan ? await opts.plan(args, signal) : { args };
            if ("error" in call) return call;
            // Requesting progress makes the client's per-call timeout an idle one, restarted by each
            // notification: a long call that reports progress is kept alive within Pi's `signal`.
            const result = await mcp.callTool(
              { name: opts.upstreamName ?? tool.name, arguments: call.args },
              { ...(signal ? { signal } : {}), onProgress: () => {}, toolCallId },
            );
            return { call, result: mirrorStructuredContent(assistantVisibleMcpResult(result)) };
          })().catch((err: unknown) => {
            completed(true);
            throw err;
          });
          if ("error" in outcome) {
            completed(true);
            return callToolResultToPi({
              content: [{ type: "text", text: outcome.error }],
              isError: true,
            });
          }
          const { call, result } = outcome;
          completed(result.isError === true);
          if (call.finish) return call.finish(result, toolCallId, signal);
          // Resources become workspace files before the adapter flattens them: embedded `resource`
          // blocks, and `resource_link` blocks read through `resources/read`.
          const spilled = await spillResourcesToWorkspace(result, {
            workspace: opts.workspace,
            ...(signal && { signal }),
            toolCallId,
            emit,
            runId,
            readResource: (uri) => mcp.readResource({ uri }, { ...(signal && { signal }) }),
          });
          return callToolResultToPi(spilled);
        },
      },
      opts.present,
    );
  };
}
