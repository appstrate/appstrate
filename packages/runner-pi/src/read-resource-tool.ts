// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * `read_resource`, the one read tool of a loop with no file system, and the form
 * a large tool result takes in a loop outside its workspace: a link read with
 * `read_resource` when there is no workspace, a file of the workspace otherwise.
 * The caller plugs what a URI resolves to (`skill://`, an integration's docs,
 * `appfile://`, a large-result link); the tool serves the text by range or by
 * pattern through the shared reader (`./large-result/reader.ts`).
 */

import { estimateTokens } from "@appstrate/core/token-budget";
import type { CallToolResult } from "@appstrate/mcp-transport";
import {
  CHUNK_REQUEST_PROPERTIES,
  ChunkRequestError,
  chunkSummary,
  isChunkRequested,
  parseChunkRequest,
  readChunk,
  type ResourceText,
} from "./large-result/reader.ts";
import { isBlobUri, parseBlobUri } from "./large-result/blob-store.ts";
import {
  budgetMcpToolResult,
  spillTextIfOverBudget,
  type ToolOutputBudgetDeps,
} from "./large-result/tool-output-spill.ts";
import type { TokenBudget } from "./large-result/token-budget.ts";
import { withApiCallStatusLine } from "./api-call-files.ts";
import { callToolResultToPi, mcpContentToPi } from "./mcp-forward.ts";
import { spillResourcesToWorkspace } from "./resource-spill.ts";
import type { WorkspacePort } from "./workspace-port.ts";
import { unsafeSchema, type ExtensionAPI, type ExtensionFactory } from "./pi-sdk.ts";
import type { PiToolResult } from "./pi-tool-result.ts";

export const READ_RESOURCE_TOOL = "read_resource";

/** The text behind `uri`, or `null` when no source of this loop serves it. */
type ResourceResolver = (uri: string, signal?: AbortSignal) => Promise<ResourceText | null>;

type ToolDefinition = Parameters<ExtensionAPI["registerTool"]>[0];
type ToolExecuteResult = Awaited<ReturnType<ToolDefinition["execute"]>>;

/** A whole read whose result the caller renders itself. */
type ResourceRenderer = (
  uri: string,
  toolCallId: string,
  signal?: AbortSignal,
) => Promise<ToolExecuteResult>;

export type ReadResourceToolOptions = {
  /** What this loop's sources serve, and only that: the model reads no other URI. */
  description: string;
  uriDescription?: string;
  resolve: ResourceResolver;
  /** The loop's budget: the text of every read is recorded on it. `null`: the loop has none. */
  toolBudget: TokenBudget | null;
  /** The last step of every read, after its text is recorded. */
  finish?: (result: ToolExecuteResult) => ToolExecuteResult;
} & (
  | {
      /** Told on an unknown URI. */
      hasWorkspace: boolean;
    }
  | {
      /** Reads whole a URI `resolve` does not serve: a range or a pattern on it is refused. */
      render: ResourceRenderer;
    }
);

const notServed = (uri: string, hasWorkspace: boolean): string =>
  `Resource not found: ${uri}. ${READ_RESOURCE_TOOL} reads only a URI you were given, copied ` +
  "verbatim, never a path: do not try variants of this one. " +
  (hasWorkspace
    ? "The files of your workspace are read with the tools of that workspace."
    : "You have no workspace: there is no file here to read another way.");

const linkNotHeld = (uri: string): string =>
  `${uri} is not available. If you did not copy it verbatim, copy it again. A large tool result is ` +
  "kept only during the turn or run that produced it: after that, only calling its tool again " +
  "gives a new link.";

export function readResourceToolFactory(options: ReadResourceToolOptions): ExtensionFactory {
  const finished = (result: ToolExecuteResult): ToolExecuteResult => {
    for (const block of result.content) {
      if (block.type === "text") options.toolBudget?.record(estimateTokens(block.text));
    }
    return options.finish?.(result) ?? result;
  };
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
          ...CHUNK_REQUEST_PROPERTIES,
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
        const request = parseChunkRequest(args);
        const source = await options.resolve(uri, signal);
        if (!source) {
          if (isBlobUri(uri)) throw new Error(linkNotHeld(uri));
          if (!("render" in options)) throw new Error(notServed(uri, options.hasWorkspace));
          if (isChunkRequested(request)) {
            throw new ChunkRequestError(
              `${uri} is read whole: \`offset\`, \`limit\` and \`pattern\` do not apply to it. ` +
                `Call ${READ_RESOURCE_TOOL} again with its \`uri\` alone.`,
            );
          }
          return finished(await options.render(uri, toolCallId, signal));
        }
        const chunk = readChunk(source, request);
        const summary = chunkSummary(uri, chunk);
        return finished({
          content: [
            { type: "text" as const, text: JSON.stringify(summary) },
            { type: "text" as const, text: chunk.text },
          ],
          details: summary,
        });
      },
    });
  };
}

/** What finishes a tool call's MCP result into the Pi result the model reads. */
export type LargeResultFinish = (
  result: CallToolResult,
  ctx: { toolCallId: string; integrationId: string; servesApiCalls?: true },
) => Promise<PiToolResult>;

/** A tool result through a loop's large-result step, still an MCP result. */
export interface KeptToolResult {
  /** The result as the model reads it, a notice in place of the text the step kept. */
  result: CallToolResult;
  /** The store's links to the texts kept; empty when it kept none. */
  links: readonly string[];
}

/** The workspace a loop reaches through a port, as {@link largeResultStep} writes to it. */
interface FinisherWorkspace {
  port: WorkspacePort;
  root?: string;
}

/**
 * The large-result step of a loop outside its workspace. Text over the budget
 * is kept in `budget`'s store first; then
 *
 * - with a `workspace`, everything kept and every embedded resource or image is
 *   copied into the workspace under `resources/<file>` and the model is given
 *   its path (`spillResourcesToWorkspace`);
 * - without one, {@link linkLargeToolResult}, a text file that stays inline being shown as text.
 */
export function largeResultStep(
  budget: ToolOutputBudgetDeps,
  opts: { workspace?: FinisherWorkspace } = {},
): (result: CallToolResult, source: string, toolCallId: string) => Promise<KeptToolResult> {
  const { workspace } = opts;
  return async (result, source, toolCallId) => {
    if (!workspace) {
      const { result: linked, links } = linkLargeToolResult(result, budget, source);
      return { result: { ...linked, content: linked.content.map(textOfResource) }, links };
    }
    const { result: budgeted, links } = keeping(budget, () =>
      budgetMcpToolResult(result, budget, source),
    );
    const spilled = await spillResourcesToWorkspace(budgeted, {
      workspace: workspace.port,
      ...(workspace.root ? { root: workspace.root } : {}),
      toolCallId,
      readResource: async (uri) => {
        const kept = budget.blobStore.read(uri);
        if (!kept) throw new Error(`${uri} is not kept by this loop`);
        return {
          // The store keeps text only; `ignoreBOM` keeps the BOM of one that has it.
          contents: [
            {
              uri,
              mimeType: kept.mimeType,
              text: new TextDecoder("utf-8", { ignoreBOM: true }).decode(kept.bytes),
            },
          ],
        };
      },
    });
    return { result: spilled, links };
  };
}

/**
 * Finish a tool result for the model of a loop outside its workspace: {@link largeResultStep}, then
 * the inline-image policy. A result of the platform's `api_call` gets its status line
 * ({@link withApiCallStatusLine}); a third-party server's never does, whatever its `_meta`.
 */
export function largeResultFinisher(
  budget: ToolOutputBudgetDeps,
  opts: { workspace?: FinisherWorkspace } = {},
): LargeResultFinish {
  const step = largeResultStep(budget, opts);
  return async (received, { toolCallId, integrationId, servesApiCalls }) => {
    const { result } = await step(received, integrationId, toolCallId);
    return callToolResultToPi(servesApiCalls ? withApiCallStatusLine(result) : result);
  };
}

/** What `keep` returned, and the links it added to the store. */
function keeping({ blobStore }: ToolOutputBudgetDeps, keep: () => CallToolResult): KeptToolResult {
  const held = new Set(blobStore.list().map((blob) => blob.uri));
  const result = keep();
  return { result, links: blobStore.list().flatMap(({ uri }) => (held.has(uri) ? [] : [uri])) };
}

/**
 * The budget step of a tool result in a loop with no workspace, still an MCP result: text over
 * `budget` is kept in its store and replaced by a link notice naming {@link READ_RESOURCE_TOOL},
 * embedded text resources are budgeted like text, an embedded binary one is named, never shown,
 * and an error result is never kept (the model must read its failure), only cut. `source` names
 * what produced the result in the store and its logs. The caller turns it into a Pi result with
 * its own image and resource policy.
 */
export function linkLargeToolResult(
  result: CallToolResult,
  budget: ToolOutputBudgetDeps,
  source: string,
): KeptToolResult {
  return keeping(budget, () => {
    const budgeted = budgetMcpToolResult(
      result.isError ? { ...result, content: result.content.map(textOfResource) } : result,
      budget,
      source,
    );
    const content = budgeted.content.map((block) => {
      if (block.type === "resource" && "blob" in block.resource) {
        return binaryNotice(block.resource);
      }
      if (
        block.type === "resource" &&
        "text" in block.resource &&
        typeof block.resource.text === "string"
      ) {
        const replacement = spillTextIfOverBudget(block.resource.text, budget, {
          mimeType: block.resource.mimeType ?? "text/plain",
          source,
        });
        if (replacement) return linkNotice(replacement);
      }
      return linkNotice(block);
    });
    return { ...budgeted, content };
  });
}

type ContentBlock = CallToolResult["content"][number];

/** An embedded text resource as a text block, so that an error is cut as one text. */
function textOfResource(block: ContentBlock): ContentBlock {
  if (block.type !== "resource" || !("text" in block.resource)) return block;
  return mcpContentToPi([block], { images: "pointer", resources: "pointer" })[0]!;
}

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
      `shown, as there is no workspace here to keep it; ask for a text format if the source ` +
      `has one.]`,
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
