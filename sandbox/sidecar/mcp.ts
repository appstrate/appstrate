// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * MCP exposure of the sidecar's tools: the `/mcp` endpoint of its control port, served to the
 * platform's run loop on MCP 2026-07-28.
 *
 * Every tool of the run's local runners, as the {@link McpHost} aggregates them, is served here.
 *
 * Key invariants:
 *
 * 1. Stateless, **per-request**: each POST builds a fresh server over the tools listed then
 *    (`serveModernPost`), serves it, and drops it. A 2025 request (the `initialize` handshake) is
 *    refused: the platform's client speaks 2026-07-28 to the sidecar.
 *
 * 2. A runner result over the run's budget spills to the run-scoped {@link BlobStore} and comes
 *    back as an MCP `resource_link` block (`McpHost`'s output budget). The caller reads the bytes
 *    through `resources/read` on this endpoint only when needed.
 *
 * Only POST is served: a stateless 2026-07-28 server has no GET stream and no session to DELETE.
 */

import type { Hono } from "hono";
import {
  parseMcpPost,
  ResourceNotFoundError,
  serveModernPost,
  type AppstrateToolDefinition,
  type ReadResourceResult,
  type Resource,
  scrubSecretMaterial,
} from "@appstrate/mcp-transport";
import { logger } from "./logger.ts";
import { hostnameOf, isControlHostAllowed } from "./control-host.ts";
import {
  ABSOLUTE_MAX_RESPONSE_SIZE,
  MAX_MCP_ENVELOPE_SIZE,
  readRequestBodyBounded,
} from "./helpers.ts";
import type { BlobStore } from "@appstrate/runner-pi/large-result";
import { SIDECAR_CALLING_RUN_HEADER } from "@appstrate/core/sidecar-types";
import { forCallingRun } from "./calling-run.ts";

/**
 * Re-exported alias for the JSON-RPC envelope cap so call sites in this
 * file read consistently. See {@link MAX_MCP_ENVELOPE_SIZE} for the
 * canonical definition (and the `SIDECAR_MAX_MCP_ENVELOPE_BYTES` env
 * override).
 */
const MAX_MCP_REQUEST_BODY_SIZE = MAX_MCP_ENVELOPE_SIZE;

function jsonRpcErrorResponse(status: number, code: number, message: string): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/**
 * The `Host` check of `/mcp` ({@link isControlHostAllowed}), answered as a JSON-RPC error. Done
 * here, not by the SDK, whose `allowedHosts` matches the port too and so refuses the dynamic port a
 * backend publishes the control port on; the SDK's own check is off (`enableDnsRebindingProtection: false`).
 * A request without `Host` is refused.
 */
function validateMcpHostHeader(req: Request, runId: string | undefined): Response | undefined {
  const hostHeader = req.headers.get("host");
  if (!hostHeader) {
    return jsonRpcErrorResponse(403, -32000, "Invalid Host header: <missing>");
  }
  if (!isControlHostAllowed(hostnameOf(hostHeader), runId)) {
    return jsonRpcErrorResponse(403, -32000, `Invalid Host header: ${hostHeader}`);
  }
  return undefined;
}

/**
 * Build the resource provider for the supplied {@link BlobStore}.
 *
 * Two surfaces:
 * - `list()` — returns an empty array. Per spec, ephemeral
 *   `resource_link` blocks emitted from tools are NOT enumerated by
 *   `resources/list`. This matches the MCP guidance for run-scoped
 *   blob caches.
 * - `read(uri)` — validates the URI is in the active run's namespace and
 *   returns the spilled text, or reads the runner resource a link stands for.
 *   Cross-run reads are silently rejected (treated as not-found per
 *   defence-in-depth).
 */
function buildBlobResourceProvider(blobStore: BlobStore) {
  return {
    list: (): Resource[] => [],
    read: async (uri: string, extra: { signal?: AbortSignal }): Promise<ReadResourceResult> => {
      const linked = await blobStore.readLink(uri, extra.signal, ABSOLUTE_MAX_RESPONSE_SIZE);
      if (linked) return linked;
      const record = blobStore.read(uri);
      if (!record) throw new ResourceNotFoundError(uri);
      // Every stored blob is a spilled text result (`spillTextIfOverBudget`): it reads back as text.
      return {
        contents: [
          {
            uri: record.uri,
            mimeType: record.mimeType,
            text: new TextDecoder("utf-8", { fatal: false }).decode(record.bytes),
          },
        ],
      };
    },
  };
}

interface MountMcpOptions {
  /** Run-scoped blob store backing the `resources/read` of spilled responses. */
  blobStore?: BlobStore;
  /**
   * Lazy provider for the MCP tool definitions `/mcp` serves.
   * Called on EVERY `/mcp` request, and `/mcp` never waits for the
   * integration boot: the integration runtime wires `McpHost.buildTools`
   * here, so tools registered after the sidecar started serving become
   * visible on the next `tools/list` without restarting anything. The
   * platform lists them once `GET /integrations` reports the specs settled.
   */
  toolsProvider?: () => AppstrateToolDefinition[];
  /** The run's id: the sidecar's container name, a `Host` `/mcp` accepts, derives from it. */
  runId?: string;
}

const MCP_SERVER_INFO = { name: "appstrate-sidecar", version: "1" };

/** The log of out-of-band `/mcp` errors, their messages scrubbed: a runner's text may hold a secret. */
const mcpLogger = {
  debug: (msg: string, data?: Record<string, unknown>) => logger.debug(msg, scrubError(data)),
  warn: (msg: string, data?: Record<string, unknown>) => logger.warn(msg, scrubError(data)),
};

function scrubError(
  data: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  return typeof data?.error === "string"
    ? { ...data, error: scrubSecretMaterial(data.error) }
    : data;
}

/** The part of Bun's `Server` (Hono's `c.env` under `Bun.serve`) that sets a request's idle timeout. */
interface BunServerTimeout {
  timeout?: (request: Request, seconds: number) => void;
}

/**
 * Mount the MCP endpoint on the supplied Hono app: each POST is served by a fresh server over the
 * tools {@link MountMcpOptions.toolsProvider} lists then.
 */
export function mountMcp(app: Hono, options: MountMcpOptions): void {
  const resources = options.blobStore ? buildBlobResourceProvider(options.blobStore) : undefined;
  app.all("/mcp", async (c) => {
    const hostError = validateMcpHostHeader(c.req.raw, options.runId);
    if (hostError) return hostError;
    if (c.req.method.toUpperCase() !== "POST") {
      return c.json(
        {
          jsonrpc: "2.0" as const,
          error: { code: -32000, message: "Method not allowed: /mcp serves POST only." },
          id: null,
        },
        405,
        { Allow: "POST" },
      );
    }
    // A tool call may run silent for longer than the server's idle timeout (a long command with no
    // output, answered over an SSE stream whose headers already left): this request has none, so
    // the call ends when the tool does or its caller closes the request.
    (c.env as BunServerTimeout | undefined)?.timeout?.(c.req.raw, 0);

    // Body-size guard: the body is pre-read (bounded) and handed on already parsed.
    // `Content-Length`, when declared, is enforced up-front; otherwise the read stops once the
    // cap is exceeded. Either way the SDK never sees a body larger than MAX_MCP_REQUEST_BODY_SIZE.
    const envelopeOversizeError = (actual: number | null) => ({
      jsonrpc: "2.0" as const,
      error: {
        code: -32600,
        message:
          actual !== null
            ? `Request body exceeds ${MAX_MCP_REQUEST_BODY_SIZE} bytes (declared ${actual}).`
            : `Request body exceeds ${MAX_MCP_REQUEST_BODY_SIZE} bytes.`,
        data: {
          reason: "PAYLOAD_TOO_LARGE",
          scope: "mcp_envelope",
          limit: MAX_MCP_REQUEST_BODY_SIZE,
          ...(actual !== null ? { actual } : {}),
          envVar: "SIDECAR_MAX_MCP_ENVELOPE_BYTES",
          hint: "Raise the JSON-RPC envelope cap via SIDECAR_MAX_MCP_ENVELOPE_BYTES.",
        },
      },
      id: null,
    });
    const declared = c.req.header("content-length");
    if (declared !== undefined) {
      const declaredLength = Number(declared);
      if (Number.isFinite(declaredLength) && declaredLength > MAX_MCP_REQUEST_BODY_SIZE) {
        return c.json(envelopeOversizeError(declaredLength), 413);
      }
    }
    const bodyBytes = await readRequestBodyBounded(c.req.raw, MAX_MCP_REQUEST_BODY_SIZE);
    if (bodyBytes === "exceeded") {
      return c.json(envelopeOversizeError(null), 413);
    }

    // Resolve tools per-request so integrations that finish booting AFTER
    // the sidecar's HTTP listener is up still surface on the next call
    // (`toolsProvider` = `host.buildTools`).
    // A malformed descriptor throws here: the 500 fails the request.
    const tools = options.toolsProvider?.() ?? [];
    const serverOptions = resources ? { resources } : {};
    // The handler aborts its signal when the caller closes the request (`c.req.raw.signal`), so
    // the abort reaches the runner's `callTool` and the runner is told to cancel.
    return forCallingRun(c.req.header(SIDECAR_CALLING_RUN_HEADER), () =>
      serveModernPost(
        {
          tools,
          serverInfo: MCP_SERVER_INFO,
          options: serverOptions,
          request: c.req.raw,
          body: bodyBytes,
          post: parseMcpPost(bodyBytes),
        },
        mcpLogger,
      ),
    );
  });
}
