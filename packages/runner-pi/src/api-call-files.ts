// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * The workspace side of an `{ns}__api_call` result, and of the calls
 * `api_upload` makes, whatever holds the workspace (a local directory, or a
 * sandbox reached through its {@link WorkspacePort}):
 *
 * - {@link readUpstreamMeta} reads the upstream status and headers the
 *   credential side ships on `_meta`, re-applying the header allowlist;
 * - {@link shapeApiCallResponse} surfaces the status to the model and honours
 *   `responseMode.toFile` (the credential side has no workspace to write to);
 * - {@link apiUploadCallThrough} dispatches one `api_upload` chunk as an
 *   `api_call` tool call;
 * - {@link apiCallSurface} is what a loop outside its workspace offers: the
 *   file-capable `api_call` and `api_upload` when the run has a workspace, the
 *   inline `api_call` alone when it has none.
 *
 * The status (and the proxy's code at status 0) is ALL that reaches the
 * model of the `_meta`: allowlisted headers are read and dropped. A raw
 * upstream URL is credential-bearing (an authorize hop's `?code=`, an S3
 * redirect's `?X-Amz-Signature=`), so an agent cannot follow a redirect the
 * proxy returned unfollowed — a known limitation, not an oversight.
 *
 * With `toFile`, the descriptor rides twice, per the MCP spec's
 * backwards-compat recommendation: as `structuredContent` and as a JSON text
 * block. Pi forwards only text/image `content` to the model, so the
 * `[api_call status=…]` line and the descriptor text are the ONLY way the
 * model sees the status.
 */

import { sanitiseRequiredScopes } from "@appstrate/core/www-authenticate";
import {
  API_CALL_ERROR_META_KEY,
  UPSTREAM_HEADER_ALLOWLIST,
  UPSTREAM_META_KEY,
  apiCallStatusLine,
  type CallToolResult,
  type UpstreamMeta,
} from "@appstrate/mcp-transport";
import {
  apiCallRequestJsonSchema,
  inlineApiCallRequestJsonSchema,
  inlineApiCallRequestSchema,
  invalidApiCallArguments,
} from "@appstrate/afps-runtime/resolvers";
import {
  resolveApiCallFileArgs,
  type ApiCallFileArgs,
  type ApiUploadCall,
} from "@appstrate/afps-runtime/resolvers/upload";
import { spillResourcesToWorkspace } from "./resource-spill.ts";
import type { RuntimeEventEmitter } from "./runtime-event.ts";
import { portFileReader, type WorkspacePort } from "./workspace-port.ts";

/**
 * Read upstream `{ status, headers }` from an `api_call` result's `_meta`,
 * applying the header allowlist again (the second layer behind the credential
 * side's own filter, so a misbehaving proxy cannot slip a header through).
 * Throws on a missing or malformed payload: every `api_call` result carries
 * it, including the ones the proxy answered itself (`status: 0`).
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

/** The code under {@link API_CALL_ERROR_META_KEY}; `null` if absent or malformed. */
function readApiCallErrorCode(result: CallToolResult): string | null {
  const raw = (result._meta as Record<string, unknown> | undefined)?.[API_CALL_ERROR_META_KEY];
  const code = (raw as { code?: unknown } | null | undefined)?.code;
  return typeof code === "string" && /^[a-z_]+$/.test(code) ? code : null;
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
  emit: RuntimeEventEmitter;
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

/**
 * The full response body: api_call returns inline `text` (small) or a
 * `resource_link` (a large body kept aside) — never an embedded `resource`.
 * A linked body is taken from its base64 `blob` when it has one (byte-exact;
 * a binary body round-tripped through `TextEncoder` would be corrupted).
 */
async function extractBodyBytes(
  result: CallToolResult,
  readResource: ReadResource,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  const enc = new TextEncoder();
  for (const block of result.content) {
    if (block.type === "text") {
      chunks.push(enc.encode(block.text));
    } else if (block.type === "resource_link") {
      signal?.throwIfAborted();
      const c = (await readResource(block.uri)).contents?.[0];
      signal?.throwIfAborted();
      if (c?.blob != null) chunks.push(new Uint8Array(Buffer.from(c.blob, "base64")));
      else if (c?.text != null) chunks.push(enc.encode(c.text));
    }
  }
  return Buffer.concat(chunks);
}

/**
 * Shape an api_call result for the model. With `responseMode.toFile`, writes
 * the body to that workspace path and returns a file descriptor; else spills
 * large bodies and resources to `resources/<file>` and prepends the status line.
 */
export async function shapeApiCallResponse(
  result: CallToolResult,
  opts: ShapeApiCallResponseOptions,
): Promise<CallToolResult> {
  opts.signal?.throwIfAborted();
  const upstream = safeUpstream(result);
  const status = upstream?.status ?? null;
  // The code describes an exchange the proxy answered itself, so it is rendered only at
  // status 0: next to a real upstream status it would contradict it.
  const code = status === 0 ? readApiCallErrorCode(result) : null;

  if (opts.toFile) {
    const bytes = await extractBodyBytes(result, opts.readResource, opts.signal);
    await opts.workspace.write(opts.toFile, bytes, opts.signal ? { signal: opts.signal } : {});
    const descriptor = {
      kind: "file" as const,
      path: opts.toFile,
      size: bytes.byteLength,
      ...(status !== null ? { status } : {}),
      ...(code !== null ? { code } : {}),
    };
    return {
      content: [{ type: "text", text: JSON.stringify(descriptor) }],
      structuredContent: descriptor,
      ...(result.isError ? { isError: true } : {}),
    };
  }

  const spilled = await spillResourcesToWorkspace(result, {
    workspace: opts.workspace,
    signal: opts.signal,
    toolCallId: opts.toolCallId,
    emit: opts.emit,
    runId: opts.runId,
    readResource: opts.readResource,
  });
  if (status === null) return spilled;
  // The spread keeps `_meta` intact; the body owns `content`.
  return {
    ...spilled,
    content: [
      {
        type: "text",
        text: apiCallStatusLine(status, code ?? undefined, upstream?.required_scopes),
      },
      ...spilled.content,
    ],
  };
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
   * The arguments sent on to the credential side: with a workspace, a
   * `{ fromFile }` body read through the port and `responseMode` taken off
   * (its `toFile` returned for {@link shapeApiCallResponse}); without one,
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
      inputSchema: apiCallRequestJsonSchema as Record<string, unknown>,
      upload: true,
      plan: (args, signal) => resolveApiCallFileArgs(args, files, signal),
    };
  }
  return {
    inputSchema: inlineApiCallRequestJsonSchema as Record<string, unknown>,
    upload: false,
    plan: async (args) => {
      const parsed = inlineApiCallRequestSchema.safeParse(args);
      return parsed.success
        ? { args: parsed.data as Record<string, unknown> }
        : { error: invalidApiCallArguments(parsed.error) };
    },
  };
}
