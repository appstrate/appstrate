// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * `read_resource`, the one read tool of a loop with no file system, and the link
 * form a large tool result takes in such a loop. The caller plugs what a URI
 * resolves to (`skill://`, an integration's docs, `appfile://`, a large-result
 * link); the tool serves the text by range or by pattern through the shared
 * reader (`./large-result/reader.ts`).
 */

import type { CallToolResult } from "@appstrate/mcp-transport";
import {
  CHUNK_REQUEST_PROPERTIES,
  chunkSummary,
  parseChunkRequest,
  readChunk,
  type ResourceText,
} from "./large-result/reader.ts";
import { parseBlobUri } from "./large-result/blob-store.ts";
import {
  budgetMcpToolResult,
  spillTextIfOverBudget,
  type ToolOutputBudgetDeps,
} from "./large-result/tool-output-spill.ts";
import { callToolResultToPi } from "./mcp-forward.ts";
import { unsafeSchema, type ExtensionAPI, type ExtensionFactory } from "./pi-sdk.ts";
import type { PiToolResult } from "./pi-tool-result.ts";

export const READ_RESOURCE_TOOL = "read_resource";

/** The text behind `uri`, or `null` when no source of this loop serves it. */
type ResourceResolver = (uri: string, signal?: AbortSignal) => Promise<ResourceText | null>;

type ToolDefinition = Parameters<ExtensionAPI["registerTool"]>[0];
type ToolExecuteResult = Awaited<ReturnType<ToolDefinition["execute"]>>;

export type ReadResourceToolOptions =
  | {
      /** What the loop's resolver serves, and only that: the model reads no other URI. */
      description: string;
      uriDescription?: string;
      /** Text sources, served by range and by pattern. */
      resolve: ResourceResolver;
    }
  | {
      description: string;
      uriDescription: string;
      /** A whole read whose result the caller renders itself; the tool takes no range. */
      render: (uri: string, toolCallId: string, signal?: AbortSignal) => Promise<ToolExecuteResult>;
    };

export function readResourceToolFactory(options: ReadResourceToolOptions): ExtensionFactory {
  const chunked = "resolve" in options;
  return (pi: ExtensionAPI) => {
    pi.registerTool({
      name: READ_RESOURCE_TOOL,
      label: READ_RESOURCE_TOOL,
      description: options.description,
      parameters: unsafeSchema<{ uri: string; offset?: number; limit?: number; pattern?: string }>({
        type: "object",
        properties: {
          uri: {
            type: "string",
            description: options.uriDescription ?? "The resource URI, verbatim as it was given.",
          },
          ...(chunked && CHUNK_REQUEST_PROPERTIES),
        },
        required: ["uri"],
        additionalProperties: false,
      }),
      async execute(toolCallId: string, params: unknown, signal?: AbortSignal) {
        const args = (params ?? {}) as Record<string, unknown>;
        const uri = args.uri;
        if (typeof uri !== "string" || uri === "") {
          throw new Error("`uri` must be a non-empty string");
        }
        if (!("resolve" in options)) return options.render(uri, toolCallId, signal);
        const request = parseChunkRequest(args);
        const source = await options.resolve(uri, signal);
        if (!source) throw new Error(`Resource not found: ${uri}`);
        const chunk = readChunk(source, request);
        const summary = chunkSummary(uri, chunk);
        return {
          content: [
            { type: "text" as const, text: JSON.stringify(summary) },
            { type: "text" as const, text: chunk.text },
          ],
          details: summary,
        };
      },
    });
  };
}

/** What finishes a tool call's MCP result into the Pi result the model reads. */
export type LargeResultFinish = (
  result: CallToolResult,
  ctx: { toolCallId: string; integrationId: string },
) => Promise<PiToolResult>;

/**
 * Finish a tool result for a loop with no workspace: text over the budget is kept
 * in `budget`'s store and replaced by a link the model reads with
 * {@link READ_RESOURCE_TOOL}. Embedded text resources are budgeted like text; an embedded binary
 * one is named, never shown. Images keep the inline-image policy.
 * An error result is never spilled (the model must read its failure), only cut.
 */
export function largeResultFinisher(budget: ToolOutputBudgetDeps): LargeResultFinish {
  return async (result, { integrationId }) => {
    const budgeted = budgetMcpToolResult(result, budget, integrationId);
    const content = budgeted.content.map((block) => {
      if (block.type === "resource" && "blob" in block.resource)
        return binaryNotice(block.resource);
      if (
        !budgeted.isError &&
        block.type === "resource" &&
        "text" in block.resource &&
        typeof block.resource.text === "string"
      ) {
        const replacement = spillTextIfOverBudget(block.resource.text, budget, {
          mimeType: block.resource.mimeType ?? "text/plain",
          source: integrationId,
        });
        if (replacement) return linkNotice(replacement);
      }
      return linkNotice(block);
    });
    return callToolResultToPi({ ...budgeted, content });
  };
}

type ContentBlock = CallToolResult["content"][number];

/**
 * An embedded binary resource, named by its media type and size: this loop has no workspace to keep
 * the bytes, and base64 in the model's context would cost megabytes of tokens for nothing.
 */
function binaryNotice(resource: { blob: string; mimeType?: string }): ContentBlock {
  const padding = resource.blob.endsWith("==") ? 2 : resource.blob.endsWith("=") ? 1 : 0;
  const bytes = Math.floor((resource.blob.length * 3) / 4) - padding;
  return {
    type: "text",
    text:
      `[Binary content (${resource.mimeType ?? "application/octet-stream"}, ${bytes} bytes) not ` +
      `shown: this run has no workspace to keep it.]`,
  };
}

/** A link to this loop's large-result store, as a text naming the tool that reads it. */
function linkNotice(block: ContentBlock): ContentBlock {
  if (block.type !== "resource_link" || !parseBlobUri(block.uri)) return block;
  return {
    type: "text",
    text:
      `[Result too large to show inline, kept at ${block.uri}. Read it with ${READ_RESOURCE_TOOL}: ` +
      `by range ({"uri": "${block.uri}", "offset": 0}) or by literal pattern ` +
      `({"uri": "${block.uri}", "pattern": "…"}).]`,
  };
}
