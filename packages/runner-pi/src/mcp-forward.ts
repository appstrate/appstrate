// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * Adapters for a Pi tool that forwards to an MCP server: the CLI's remote MCP
 * tools.
 */

import { isPlainObject } from "@appstrate/core/safe-json";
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
 * by the caller — hence api_call's `[api_call status=…]` line and its
 * JSON-descriptor text block.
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
  /** Workspace root resources spill under. */
  workspace: string;
  /** Adapts a call's arguments and result. Default: forwarded verbatim. */
  plan?: (args: Record<string, unknown>, signal?: AbortSignal) => Promise<McpToolCallPlan>;
  /** How a call is shown in the transcript. */
  present?: ToolPresenter;
}

/** Keywords of a declared schema the loop checks as they are. */
const CHECKED_KEYWORDS = [
  "type",
  "enum",
  "const",
  "required",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
];

/** What each `$ref` followed stands for. */
type References = ReadonlyMap<unknown, Record<string, unknown>>;

/** How many references in a row are followed: past them, a value is left to the server. */
const REFERENCE_DEPTH = 8;

/**
 * The part of a tool's input schema the loop decides. It accepts what the declared one accepts:
 * the server validates the arguments (MCP: servers MUST validate all tool inputs).
 */
function checkedInput(inputSchema: AppstrateTool["inputSchema"]): Record<string, unknown> {
  const { $id: _, ...schema } = inputSchema;
  const definitions = ["$defs", "definitions"].flatMap((keyword) => {
    const declared = schema[keyword];
    if (!isPlainObject(declared)) return [];
    return Object.entries(declared).flatMap(([name, definition]) =>
      // A reference writes these characters escaped.
      /[~/%]/.test(name) ? [] : [[`#/${keyword}/${name}`, definition] as const],
    );
  });
  let references: References = new Map();
  for (let depth = 0; depth < REFERENCE_DEPTH && definitions.length > 0; depth++) {
    const followed = references;
    references = new Map(
      definitions.map(([ref, schema]) => [ref, checkedSchema(schema, followed)]),
    );
  }
  return checkedSchema(schema, references);
}

function checkedSchema(declared: unknown, references: References): Record<string, unknown> {
  // Below an `$id`, a `$ref` names a definition of that schema.
  if (!isPlainObject(declared) || "$id" in declared) return {};
  // Before 2020-12, a `$ref` replaces the keywords beside it.
  if ("$ref" in declared) return references.get(declared.$ref) ?? {};
  const { properties, items, additionalProperties: rest, allOf } = declared;
  const checked: Record<string, unknown> = {};
  if (isPlainObject(properties)) {
    checked.properties = Object.fromEntries(
      Object.entries(properties).map(([name, schema]) => [name, checkedSchema(schema, references)]),
    );
  }
  // Beside `patternProperties`, `additionalProperties` describes only the keys they leave.
  if (rest !== undefined && !("patternProperties" in declared)) {
    checked.additionalProperties = rest === false ? false : checkedSchema(rest, references);
  }
  // Beside `prefixItems`, `items` describes only the items after it. Without a `type`, a value that is
  // not a list is accepted, and the loop would make it one.
  if (isPlainObject(items) && "type" in declared && !("prefixItems" in declared)) {
    checked.items = checkedSchema(items, references);
  }
  // Each member of a value is read by one schema: its own, else the union's.
  if (Object.keys(checked).length === 0) {
    Object.assign(checked, checkedUnion(declared.anyOf ?? declared.oneOf, references));
  }
  for (const keyword of CHECKED_KEYWORDS) {
    if (keyword in declared) checked[keyword] = declared[keyword];
  }
  // A reference beside a default is often written so.
  if (Object.keys(checked).length === 0 && Array.isArray(allOf) && allOf.length === 1) {
    return checkedSchema(allOf[0], references);
  }
  return checked;
}

/**
 * What is checked of a union: its branches when one alone is not `null` (an optional value is often
 * written so), else their types when each has one. Converting by every branch would multiply the work
 * at each nested union.
 */
function checkedUnion(declared: unknown, references: References): Record<string, unknown> {
  if (!Array.isArray(declared)) return {};
  const branches = declared.map((branch) => checkedSchema(branch, references));
  if (branches.filter(({ type }) => type !== "null").length === 1) {
    return {
      anyOf: branches.map((branch) => (branch.type === "null" ? { type: "null" } : branch)),
    };
  }
  const types = branches.flatMap(({ type }) => type);
  return types.includes(undefined) ? {} : { type: [...new Set(types)] };
}

/** A Pi tool forwarding each call to an MCP client. */
export function mcpToolForwardFactory(opts: McpToolForwardOptions): ExtensionFactory {
  const { mcp, tool } = opts;
  return (pi) => {
    registerIntegrationTool(
      pi,
      readToolIntegration(tool),
      {
        name: tool.name,
        label: tool.name,
        description: tool.description ?? `Integration tool: ${tool.name}`,
        // Pi declares a tool by serialising its `parameters`: the model reads the server's schema.
        parameters: unsafeSchema<Record<string, unknown>>({
          ...checkedInput(tool.inputSchema),
          toJSON: () => tool.inputSchema,
        }),
        async execute(toolCallId, params, signal) {
          const args = (params as Record<string, unknown>) ?? {};
          const call: McpToolCallPlan = opts.plan ? await opts.plan(args, signal) : { args };
          if ("error" in call) {
            return callToolResultToPi({
              content: [{ type: "text", text: call.error }],
              isError: true,
            });
          }
          // Requesting progress makes the client's per-call timeout an idle one, restarted by each
          // notification: a long call that reports progress is kept alive within Pi's `signal`.
          const raw = await mcp.callTool(
            { name: opts.upstreamName ?? tool.name, arguments: call.args },
            { ...(signal ? { signal } : {}), onProgress: () => {}, toolCallId },
          );
          const result = mirrorStructuredContent(assistantVisibleMcpResult(raw));
          if (call.finish) return call.finish(result, toolCallId, signal);
          // Resources become workspace files before the adapter flattens them: embedded `resource`
          // blocks, and `resource_link` blocks read through `resources/read`.
          const spilled = await spillResourcesToWorkspace(result, {
            workspace: opts.workspace,
            ...(signal && { signal }),
            toolCallId,
            readResource: (uri) => mcp.readResource({ uri }, { ...(signal && { signal }) }),
          });
          return callToolResultToPi(spilled);
        },
      },
      opts.present,
    );
  };
}
