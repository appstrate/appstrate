// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * The workspace side of an `{ns}__api_call` result, and of the calls
 * `api_upload` makes, whatever holds the workspace (a local directory, or a
 * sandbox reached through its {@link WorkspacePort}):
 *
 * - {@link readUpstreamMeta} reads the upstream status and headers the
 *   credential side ships on `_meta`, re-applying the header allowlist;
 * - {@link withApiCallStatusLine} surfaces the status to the model;
 * - {@link shapeApiCallResponse} honours `responseMode.toFile` (the credential
 *   side has no workspace to write to);
 * - {@link apiUploadCallThrough} dispatches one `api_upload` chunk as an
 *   `api_call` tool call;
 * - {@link apiCallSurface} is what a loop outside its workspace offers: the
 *   file-capable `api_call` and `api_upload` when the run has a workspace, the
 *   inline `api_call` alone when it has none.
 *
 * Of the `_meta`, the model gets the status and the `Location` of a 3xx, which
 * the credential side returned unfollowed for the caller to fetch itself: a
 * signed URL (#2154). A call that substitutes a credential is refused such a
 * redirect, as its `Location` could carry the value back. Every other header is
 * read and dropped.
 *
 * With `toFile`, the descriptor rides twice, per the MCP spec's
 * backwards-compat recommendation: as `structuredContent` and as a JSON text
 * block. Pi forwards only text/image `content` to the model, so the
 * `[api_call status=…]` line and the descriptor text are the ONLY way the
 * model sees the status.
 */

import { sanitiseRequiredScopes } from "@appstrate/core/www-authenticate";
import {
  UPSTREAM_HEADER_ALLOWLIST,
  UPSTREAM_META_KEY,
  apiCallStatusLine,
  type CallToolResult,
  type UpstreamMeta,
} from "@appstrate/mcp-transport";
import {
  inlineApiCallRequestJsonSchema,
  inlineApiCallRequestSchema,
  invalidApiCallArguments,
  withJsonBodyAsText,
  workspaceApiCallRequestJsonSchema,
  workspaceApiCallRequestSchema,
} from "@appstrate/afps-runtime/resolvers";
import {
  resolveApiCallFileArgs,
  type ApiCallFileArgs,
  type ApiUploadCall,
} from "@appstrate/afps-runtime/resolvers/upload";
import {
  resourceBytes,
  spillResourcesToWorkspace,
  type EmbeddedResource,
} from "./resource-spill.ts";
import type { RuntimeEventEmitter } from "./runtime-event.ts";
import { portFileReader, type WorkspacePort } from "./workspace-port.ts";

/**
 * Read upstream `{ status, headers }` from an `api_call` result's `_meta`,
 * applying the header allowlist again (the second layer behind the credential
 * side's own filter, so a misbehaving proxy cannot slip a header through).
 * Throws on a missing or malformed payload: every `api_call` result carries it.
 */
export function readUpstreamMeta(result: CallToolResult): UpstreamMeta {
  const meta = result._meta as Record<string, unknown> | undefined;
  if (!meta) {
    throw new Error(
      `api_call: missing _meta on CallToolResult — credential side protocol violation`,
    );
  }
  const raw = meta[UPSTREAM_META_KEY];
  if (raw === undefined) {
    throw new Error(`api_call: missing _meta['${UPSTREAM_META_KEY}'] on CallToolResult`);
  }
  if (typeof raw !== "object" || raw === null) {
    throw new Error(`api_call: _meta['${UPSTREAM_META_KEY}'] must be an object, got ${typeof raw}`);
  }
  const obj = raw as { status?: unknown; headers?: unknown; required_scopes?: unknown };
  if (typeof obj.status !== "number" || !Number.isInteger(obj.status)) {
    throw new Error(`api_call: _meta['${UPSTREAM_META_KEY}'].status must be an integer`);
  }
  const headersRaw = obj.headers;
  if (typeof headersRaw !== "object" || headersRaw === null) {
    throw new Error(`api_call: _meta['${UPSTREAM_META_KEY}'].headers must be an object`);
  }
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(headersRaw as Record<string, unknown>)) {
    if (typeof value !== "string") continue;
    const lower = name.toLowerCase();
    if (UPSTREAM_HEADER_ALLOWLIST.has(lower)) headers[lower] = value;
  }
  // Optional and advisory: rendered into the model's status line, so re-validated here and
  // never a protocol violation.
  const scopes = obj.required_scopes;
  const requiredScopes = sanitiseRequiredScopes(Array.isArray(scopes) ? scopes : undefined);
  return {
    status: obj.status,
    headers,
    ...(requiredScopes.length ? { required_scopes: requiredScopes } : {}),
  };
}

type ReadResource = (uri: string) => Promise<{
  contents: Array<{ uri: string; mimeType?: string; text?: string; blob?: string }>;
}>;

interface ShapeApiCallResponseOptions {
  signal?: AbortSignal;
  /** The workspace `toFile` and spilled resources are written to. */
  workspace: WorkspacePort;
  /** `responseMode.toFile` — workspace-relative path to write the body to. */
  toFile?: string;
  toolCallId: string;
  runId: string;
  emit?: RuntimeEventEmitter;
  /** Reads a `resource_link` the result points to (a body kept aside for being large). */
  readResource: ReadResource;
}

/** Upstream status + meta, or `null` when the result carries no `_meta` (defensive). */
function safeUpstream(result: CallToolResult): UpstreamMeta | null {
  try {
    return readUpstreamMeta(result);
  } catch {
    return null;
  }
}

/** Where a 3xx points. The credential side follows the redirects it may: one it returns, it did not. */
function redirectLocation({ status, headers }: UpstreamMeta): string | undefined {
  return status >= 300 && status < 400 ? headers.location : undefined;
}

/**
 * An `api_call` result led by its status line, which stands alone for an empty body. A result that
 * carries no upstream status is returned as is. Applied once the body is budgeted, so the line
 * stays inline beside a body kept aside, and out of the file or link that keeps it.
 */
export function withApiCallStatusLine(result: CallToolResult): CallToolResult {
  const upstream = safeUpstream(result);
  if (!upstream) return result;
  const { status, required_scopes } = upstream;
  const body = result.content.filter((block) => block.type !== "text" || block.text !== "");
  const line = apiCallStatusLine(status, undefined, required_scopes, redirectLocation(upstream));
  return { ...result, content: [{ type: "text", text: line }, ...body] };
}

/**
 * The full response body, whichever block carries it: `text`, an `image` or an embedded
 * `resource` for a binary one, or a `resource_link` for one kept aside. A block without
 * bytes throws: skipped, it would leave a short or empty file that reads as a success.
 */
async function extractBodyBytes(
  result: CallToolResult,
  readResource: ReadResource,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  for (const block of result.content) {
    let part: EmbeddedResource | undefined;
    if (block.type === "text") {
      part = block;
    } else if (block.type === "resource") {
      part = block.resource;
    } else if (block.type === "resource_link") {
      signal?.throwIfAborted();
      part = (await readResource(block.uri)).contents[0];
      signal?.throwIfAborted();
    } else {
      part = { blob: block.data };
    }
    const bytes = part && resourceBytes(part);
    if (!bytes) throw new Error(`api_call: the response's ${block.type} block holds no bytes`);
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

/**
 * Shape an api_call result for the model. With `responseMode.toFile`, writes
 * the body to that workspace path and returns a file descriptor; else spills
 * large bodies and resources to `resources/<file>`.
 */
export async function shapeApiCallResponse(
  result: CallToolResult,
  opts: ShapeApiCallResponseOptions,
): Promise<CallToolResult> {
  opts.signal?.throwIfAborted();
  if (opts.toFile) {
    const upstream = safeUpstream(result);
    const location = upstream ? redirectLocation(upstream) : undefined;
    const bytes = await extractBodyBytes(result, opts.readResource, opts.signal);
    await opts.workspace.write(opts.toFile, bytes, opts.signal ? { signal: opts.signal } : {});
    const descriptor = {
      kind: "file" as const,
      path: opts.toFile,
      size: bytes.byteLength,
      ...(upstream ? { status: upstream.status } : {}),
      ...(location ? { location } : {}),
    };
    return {
      content: [{ type: "text", text: JSON.stringify(descriptor) }],
      structuredContent: descriptor,
      ...(result.isError ? { isError: true } : {}),
    };
  }

  return spillResourcesToWorkspace(result, {
    workspace: opts.workspace,
    signal: opts.signal,
    toolCallId: opts.toolCallId,
    emit: opts.emit,
    runId: opts.runId,
    readResource: opts.readResource,
  });
}

/** Calls one tool of the run by name: the `{ns}__api_call` an upload goes through. */
type CallTool = (
  name: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
) => Promise<CallToolResult>;

/**
 * One `api_upload` chunk as an `api_call` tool call: the bytes go as
 * `{ fromBytes, encoding: "base64" }`, the upstream status and headers come
 * back from `_meta` ({@link readUpstreamMeta}, which throws when it is
 * missing). A tool-level error is returned as its status, not thrown: the
 * adapter decides. Upload-protocol responses are small (about a kilobyte),
 * well under the inline threshold, so the body is the result's text blocks.
 */
export function apiUploadCallThrough(callTool: CallTool): ApiUploadCall {
  return async (req, signal) => {
    const args: Record<string, unknown> = { target: req.target, method: req.method };
    if (req.connection !== undefined) args.connection = req.connection;
    if (req.headers && Object.keys(req.headers).length > 0) args.headers = req.headers;
    if (req.body !== undefined) {
      args.body =
        typeof req.body === "string"
          ? req.body
          : { fromBytes: Buffer.from(req.body).toString("base64"), encoding: "base64" };
    }
    const result = await callTool(req.apiCallToolName, args, signal);
    const meta = readUpstreamMeta(result);
    const body = result.content
      .filter((c): c is { type: "text"; text: string } => c.type === "text")
      .map((c) => c.text)
      .join("");
    return { status: meta.status, headers: meta.headers, body };
  };
}

/** The `api_call` a loop outside its workspace offers, and whether `api_upload` comes with it. */
export interface ApiCallSurface {
  /** The JSON Schema the `api_call` tool announces. */
  inputSchema: Record<string, unknown>;
  /** `api_upload` is offered beside `api_call`: it reads its file from the workspace. */
  upload: boolean;
  /**
   * The arguments sent on to the credential side: with a workspace, checked
   * against the announced schema, every workspace file of the body read
   * through the port and `responseMode` taken off (its `toFile` returned for
   * {@link shapeApiCallResponse}); without one,
   * the inline schema's arguments, and a workspace-bound form refused.
   */
  plan(args: Record<string, unknown>, signal?: AbortSignal): Promise<ApiCallFileArgs>;
}

/**
 * What `api_call` takes in a loop outside its workspace: every file form
 * (`fromFile`, `responseMode`) and `api_upload` when `workspace` is a port,
 * none of them when it is `null`.
 */
export function apiCallSurface(workspace: WorkspacePort | null): ApiCallSurface {
  if (workspace) {
    const files = portFileReader(workspace);
    return {
      inputSchema: workspaceApiCallRequestJsonSchema as Record<string, unknown>,
      upload: true,
      plan: (args, signal) => {
        // The announced schema, strictly: a form it does not offer is refused, never dropped.
        const parsed = workspaceApiCallRequestSchema.safeParse(withJsonBodyAsText(args));
        if (!parsed.success)
          return Promise.resolve({ error: invalidApiCallArguments(parsed.error) });
        return resolveApiCallFileArgs(parsed.data as Record<string, unknown>, files, signal);
      },
    };
  }
  return {
    inputSchema: inlineApiCallRequestJsonSchema as Record<string, unknown>,
    upload: false,
    plan: async (args) => {
      const parsed = inlineApiCallRequestSchema.safeParse(withJsonBodyAsText(args));
      return parsed.success
        ? { args: parsed.data as Record<string, unknown> }
        : { error: invalidApiCallArguments(parsed.error) };
    },
  };
}
