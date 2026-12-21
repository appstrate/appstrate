// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * Reusable credential-injecting HTTP-call core. {@link makeApiCallTool}
 * builds the `Tool` an integration's `{ns}__api_call` surface exposes to
 * the LLM (method, target URL, optional headers/body, responseMode). The
 * core is credential-source-agnostic: the caller closes over whatever
 * credential / transport state it needs and hands a {@link ApiCallFn}
 * to {@link makeApiCallTool}. The local + remote integration resolvers in
 * `integration-api-call.ts` reuse this module verbatim.
 *
 * Scope of THIS module: request-body materialisation (string / `{ fromBytes }`
 * / `{ fromFile }` / `{ multipart }`, with streaming + size caps), the
 * workspace-rooted path-safety pipeline, the JSON-schema surfaced to the
 * LLM, and response serialisation ({@link serializeFetchResponse}).
 *
 * The OUTBOUND half of an api_call, allowlist gate included, is `fetchApiCall`
 * (`./api-call-engine.ts`).
 *
 * Specification: `afps-spec/spec.md` §8.2, §8.4 — file-reference IO.
 */

import * as fsPromises from "node:fs/promises";
import * as nodePath from "node:path";

import { z } from "zod";
import { isTextShapedMime, normalizeMime } from "@appstrate/afps-shared/mime";
import { API_METHODS } from "@appstrate/core/api-access";
import { PLACEHOLDER } from "@appstrate/afps-shared/request-template";
import type { JSONSchema, Tool, ToolContext, ToolResult } from "@afps-spec/types";
import { ResolverError } from "../errors.ts";

/**
 * Default inline cap for response bodies that come back without an
 * explicit `responseMode.maxInlineBytes`: 256 KB.
 */
const defaultInlineLimit = 256 * 1024;

/**
 * Hard upper bound on `responseMode.maxInlineBytes` — the agent-supplied
 * inline-bytes budget that controls how much of an upstream response is
 * returned inline (vs. spilled to a file or blob). 1 MB is deliberately
 * smaller than the sidecar's `ABSOLUTE_MAX_RESPONSE_SIZE` (32 MB, used as
 * the upstream-buffer ceiling before spillover): inlining a 32 MB blob into
 * the agent's tool result would poison its context regardless of whether
 * the sidecar can buffer it. The two constants thus serve distinct roles
 * — schema cap for inline payloads vs. transport buffer ceiling — and
 * intentionally differ. Any agent-supplied value above this is silently
 * capped.
 */
export const ABSOLUTE_MAX_RESPONSE_SIZE = 1_000_000;

/**
 * Absolute ceiling for any request-body cap override. Above this, raising
 * the limit stops being a config knob and starts being real engineering
 * (a streaming refactor, chunked uploads), so an override past it is
 * refused rather than honoured.
 *
 * Single-sourced: `sandbox/sidecar/helpers.ts` imports this rather than
 * spelling `100 * 1024 * 1024` a second time, and applies it to its own
 * `SIDECAR_MAX_MCP_ENVELOPE_BYTES` knob too.
 */
export const ABSOLUTE_BODY_CEILING = 100 * 1024 * 1024;

/**
 * Resolve the request-body cap from `SIDECAR_MAX_REQUEST_BODY_BYTES`,
 * falling back to 10 MB when unset/empty.
 *
 * Strict on purpose: a malformed or over-ceiling override THROWS instead of
 * quietly reverting to the default, because a cap the operator believes
 * they raised and did not is a silent production incident. Message wording
 * is kept identical to the sidecar's `readPositiveIntEnv` — the two used to
 * be separate parsers and operators may match on either text.
 *
 * `process` is read through `globalThis` so the module still loads in a
 * runtime without it (this package is published and runs outside Bun/Node).
 */
function readRequestBodyCapEnv(): number {
  const name = "SIDECAR_MAX_REQUEST_BODY_BYTES";
  const raw = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
    ?.env?.[name];
  if (raw === undefined || raw === "") return 10 * 1024 * 1024;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer (bytes), got ${JSON.stringify(raw)}.`);
  }
  if (parsed > ABSOLUTE_BODY_CEILING) {
    throw new Error(
      `${name}=${parsed} exceeds the absolute ceiling of ${ABSOLUTE_BODY_CEILING} (bytes). ` +
        `Caps above this require code changes (memory pressure on the sidecar).`,
    );
  }
  return parsed;
}

/**
 * Hard upper bound on `{ fromFile }`, `{ fromBytes }` and `{ multipart }`
 * request bodies — checked client-side so over-sized uploads fail with a
 * typed error instead of a 413. Default 10 MB, configurable via
 * `SIDECAR_MAX_REQUEST_BODY_BYTES`.
 *
 * SOLE reader of that variable, and strict: a cap that silently did not
 * take effect is worse than a process that refuses to start.
 *
 * The 10 MB literal is the default for the standalone/CLI resolver path,
 * which has no sidecar to align with.
 */
export const MAX_REQUEST_BODY_SIZE = readRequestBodyCapEnv();

/**
 * Above this size, `{ fromFile }` uploads are streamed from disk instead
 * of being read into memory first — applied by {@link resolveBodyForFetch}
 * when the caller opts into streaming.
 *
 * Sole source: nothing mirrors this value; it is not a
 * sidecar knob and not settable, so changing it is a code change here.
 */
export const STREAMING_THRESHOLD = 1 * 1024 * 1024;

/**
 * Hard upper bound on streamed request/response bodies — `{ fromFile }`
 * uploads larger than this fail client-side with a typed error before any
 * bytes hit the wire, and streamed responses are cut off at it.
 *
 * Sole source, like {@link STREAMING_THRESHOLD}: the `api_upload` engine
 * (`resolvers/upload/engine.ts`, run by the sidecar and by a loop in the
 * platform's process) and the platform's `/api/credential-proxy/proxy` route
 * both import this one.
 */
export const MAX_STREAMED_BODY_SIZE = 100 * 1024 * 1024;

// ─── Zod schemas for api_call arguments ──────────────────────────────────────
// Single source of truth: derive the JSON schema surfaced to the LLM and the
// runtime validation in execute() from these definitions. Aligned with `apps/api/AGENTS.md`
// § "Validation (Zod)": every JSON body is read through a schema, never cast.

/**
 * The request-body rule the `api_call` `body` description states (the schema
 * below, which the platform's `api_call` and the CLI's announce): a model that
 * re-types a long generated string into tool arguments truncates it, and the
 * upstream accepts the truncated value.
 */
export const API_CALL_BODY_FROM_FILE_RULE =
  "Never re-type file contents or base64 into the body: retyped long strings get silently " +
  "corrupted. Write the complete request body to a workspace file and pass { fromFile } (set " +
  "Content-Type in headers) — also for a JSON body embedding a file's base64.";

const fromFileBodySchema = z.object({
  fromFile: z.string().describe("Workspace-relative path to a file to send as the request body"),
});

/**
 * Format a byte count for human-readable Zod descriptions. Picks the
 * largest unit at which the value renders as a positive integer, so a
 * 10 MB cap shows as "10 MB" rather than "10485760 bytes" and a sub-MB
 * cap shows as e.g. "512 KB" rather than "0 MB".
 */
function formatByteCap(bytes: number): string {
  if (bytes >= 1024 * 1024 && bytes % (1024 * 1024) === 0) {
    return `${bytes / (1024 * 1024)} MB`;
  }
  if (bytes >= 1024 && bytes % 1024 === 0) {
    return `${bytes / 1024} KB`;
  }
  return `${bytes} bytes`;
}

const MAX_REQUEST_BODY_DISPLAY = formatByteCap(MAX_REQUEST_BODY_SIZE);

const fromBytesBodySchema = z.object({
  fromBytes: z
    .string()
    .describe(
      `Base64-encoded body bytes (small inline payloads only; hard cap ${MAX_REQUEST_BODY_DISPLAY}). ` +
        "Standard base64 (RFC 4648 §4, alphabet `+/`) only. " +
        "URL-safe base64 (`-_`) and MIME-folded base64 (with whitespace/newlines) are not accepted.",
    ),
  encoding: z.literal("base64"),
});

// Multipart part header fields (`name`, `filename`, `contentType`) are
// emitted verbatim into the part headers (`Content-Disposition`,
// `Content-Type`). A CR, LF, or NUL byte in any of them would let a
// caller inject arbitrary headers — or split the multipart envelope —
// from purely text input. Reject these eagerly at the schema layer so
// the transport never has to think about it.
const headerSafeString = z.string().refine((s) => !/[\r\n\0]/.test(s), {
  message: "Must not contain CR, LF, or NUL characters",
});

const multipartTextPartSchema = z
  .object({
    name: headerSafeString.describe("Form field name"),
    value: z.string().describe("UTF-8 string value for this field"),
    contentType: headerSafeString
      .optional()
      .describe(
        "Optional `Content-Type` header for this part (e.g. `application/json; charset=UTF-8`). " +
          "When omitted, FormData defaults to `text/plain` with no explicit part header. " +
          "Required for upload patterns where the server inspects per-part Content-Type, " +
          "such as Google Drive's multipart resumable upload metadata part.",
      ),
  })
  .strict();

const multipartFilePartSchema = z
  .object({
    name: headerSafeString.describe("Form field name"),
    fromFile: z.string().describe("Workspace-relative path to a file"),
    filename: headerSafeString
      .optional()
      .describe(
        "Optional override for the `filename` attribute in `Content-Disposition`. " +
          "Defaults to the basename of `fromFile`.",
      ),
    contentType: headerSafeString
      .optional()
      .describe(
        "Optional `Content-Type` header for this part. Defaults to `application/octet-stream`.",
      ),
  })
  .strict();

const multipartBytesPartSchema = z
  .object({
    name: headerSafeString.describe("Form field name"),
    fromBytes: z.string().describe("Base64-encoded part bytes (standard RFC 4648 §4 only)"),
    encoding: z.literal("base64"),
    filename: headerSafeString
      .optional()
      .describe("Optional `filename` attribute for `Content-Disposition`."),
    contentType: headerSafeString
      .optional()
      .describe(
        "Optional `Content-Type` header for this part. Defaults to `application/octet-stream`.",
      ),
  })
  .strict();

const multipartPartSchema = z.union([
  multipartTextPartSchema,
  multipartFilePartSchema,
  multipartBytesPartSchema,
]);

const multipartBodySchema = z.object({
  multipart: z
    .array(multipartPartSchema)
    .min(1)
    .describe(
      "Compose a multipart/form-data body mixing text fields and workspace files or inline bytes",
    ),
});

const requestBodySchema = z.union([
  z.string(),
  fromFileBodySchema,
  fromBytesBodySchema,
  multipartBodySchema,
  z.null(),
]);

const responseModeSchema = z
  .object({
    toFile: z
      .string()
      .optional()
      .describe(
        "Workspace-relative path to stream the response body into (use for binary downloads)",
      ),
    maxInlineBytes: z
      .number()
      .int()
      .min(0)
      .max(ABSOLUTE_MAX_RESPONSE_SIZE)
      .optional()
      .describe(
        `Inline size cap; defaults to ${defaultInlineLimit} bytes when absent. Larger responses auto-spill to a file.`,
      ),
  })
  .optional();

/**
 * An absolute http(s) URL, `{{field}}`s allowed after the scheme. A pattern, not `z.url()`:
 * its `format: "uri"` refuses `{` and `}` in the validator the agent's tool call meets first.
 * A backslash is refused in the authority: WHATWG reads it as a path delimiter.
 * Pattern flags do not reach the JSON schema, hence the spelled-out case.
 * Pattern only, so every validator applies the same rule; the rendered URL is parsed at send time.
 */
const FROM_BYTES_BODY_RULE = `{ fromBytes, encoding: 'base64' } for small inline binary payloads (hard cap ${MAX_REQUEST_BODY_DISPLAY}; standard base64 RFC 4648 §4 only — alphabet \`+/\`, no URL-safe \`-_\` or MIME line-folding)`;

const httpUrl = z.string().regex(/^[Hh][Tt][Tt][Pp][Ss]?:\/\/[^\s/?#\\]+(?:[/?#].*)?$/);
/** A URL-valued credential field, then nothing, `/`, `?` or `#`: `{{site_url}}/wp-json/…`. */
const URL_FIELD_TARGET = new RegExp(`^${PLACEHOLDER.source}(?:[/?#].*)?$`);

/** Zod schema for `api_call` arguments — validated at runtime in execute(). */
export const apiCallRequestSchema = z.object({
  method: z.enum(API_METHODS).describe("HTTP method for the upstream request"),
  // A union, not a refine: it reaches the JSON schema every api_call tool publishes.
  target: z
    .union([httpUrl, z.string().regex(URL_FIELD_TARGET)], {
      error: "target must be an absolute http(s) URL or start with a {{field}} holding one",
    })
    .describe(
      "Absolute URL of the upstream endpoint, or a {{field}} holding the base URL followed by a path or query. Any other {{field}} is percent-encoded as one URL component: write the URL's own `/`, `?` and `&` in the target",
    ),
  headers: z
    .record(z.string(), z.string())
    .optional()
    .describe("Headers forwarded to the upstream (credential headers are injected server-side)"),
  body: requestBodySchema
    .optional()
    .describe(
      `Request body. ${API_CALL_BODY_FROM_FILE_RULE} Use { fromFile: 'path' } (workspace-relative) for a body in a file, ` +
        `${FROM_BYTES_BODY_RULE}, ` +
        "or { multipart: [...] } to compose a multipart/form-data body mixing text fields and workspace files.",
    ),
  substituteBody: z
    .boolean()
    .optional()
    .describe(
      "When true, the sidecar substitutes `{{credential}}` placeholders inside the request body before forwarding upstream, each value escaped for the body's Content-Type: JSON, form, XML, multipart or text/plain (as is). Under any other Content-Type, or none, a body holding a placeholder is refused. Off by default to avoid accidental token leaks into payloads. Requires a text body (string) — incompatible with { fromBytes } / { fromFile } / { multipart }.",
    ),
  responseMode: responseModeSchema,
});

/**
 * JSON schema for `api_call` arguments — derived once from
 * `apiCallRequestSchema`. Exported so non-Zod consumers (notably
 * `@appstrate/runner-pi`'s container-mode dispatcher, which composes its
 * own parameters object per `{ns}__api_call` tool) can paste in the
 * canonical discriminated body / responseMode shapes without re-deriving
 * them. Without this, the LLM-facing schema for `body` is `{}` (any) and
 * models routinely JSON-stringify object bodies — `{ fromFile: "x" }`
 * arrives as a string, resolveBodyForFetch's file-reading branch never
 * runs, and the literal `{"fromFile":"x"}` is forwarded upstream as the
 * request body.
 */
export const apiCallRequestJsonSchema: JSONSchema = z.toJSONSchema(apiCallRequestSchema, {
  target: "draft-7",
}) as JSONSchema;

/** A multipart body of text fields and inline bytes only: what crosses to the credential side. */
const inlineMultipartBodySchema = z
  .object({
    multipart: z
      .array(z.union([multipartTextPartSchema, multipartBytesPartSchema]))
      .min(1)
      .describe("Compose a multipart/form-data body mixing text fields and inline bytes"),
  })
  .strict();

/** An inline multipart body: its text fields and inline-bytes parts. */
export type InlineMultipartBody = z.infer<typeof inlineMultipartBodySchema>;

/**
 * {@link apiCallRequestSchema} for a caller with no workspace: the body is a string, inline
 * bytes or a multipart of text fields and inline bytes, and no response mode (each of its forms
 * writes or spills to a file). Strict, as its JSON schema announces: a workspace-bound form is
 * refused, never dropped.
 */
export const inlineApiCallRequestSchema = apiCallRequestSchema
  .omit({ responseMode: true })
  .extend({
    body: z
      .union([z.string(), fromBytesBodySchema.strict(), inlineMultipartBodySchema, z.null()])
      .optional()
      .describe(
        `Request body: a string, ${FROM_BYTES_BODY_RULE}, ` +
          "or { multipart: [...] } to compose a multipart/form-data body of text fields and inline bytes.",
      ),
  })
  .strict();

/**
 * {@link apiCallRequestSchema} for a loop that reaches its workspace through a port and sends the
 * call to a credential side holding none: every body form, and `responseMode.toFile` alone (a large
 * response is kept aside by the platform, so no inline cap is offered). Strict, as its JSON schema
 * announces.
 */
export const workspaceApiCallRequestSchema = apiCallRequestSchema
  .extend({
    body: z
      .union([
        z.string(),
        fromFileBodySchema.strict(),
        fromBytesBodySchema.strict(),
        multipartBodySchema.strict(),
        z.null(),
      ])
      .optional()
      .describe(
        `Request body. ${API_CALL_BODY_FROM_FILE_RULE} Use { fromFile: 'path' } (workspace-relative) for a body in a file, ` +
          `${FROM_BYTES_BODY_RULE}, ` +
          "or { multipart: [...] } to compose a multipart/form-data body mixing text fields and workspace files.",
      ),
    responseMode: z
      .object({
        toFile: z
          .string()
          .describe(
            "Workspace-relative path to stream the response body into (use for binary downloads)",
          ),
      })
      .strict()
      .optional(),
  })
  .strict();

/** {@link workspaceApiCallRequestSchema} as the JSON Schema a tool announces. */
export const workspaceApiCallRequestJsonSchema: JSONSchema = z.toJSONSchema(
  workspaceApiCallRequestSchema,
  { target: "draft-7" },
) as JSONSchema;

/** What a caller is told of `api_call` arguments its schema refuses. */
export function invalidApiCallArguments(error: z.ZodError): string {
  return `Invalid api_call arguments: ${error.issues
    .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
    .join(", ")}`;
}

/** {@link inlineApiCallRequestSchema} as the JSON Schema a tool announces. */
export const inlineApiCallRequestJsonSchema: JSONSchema = z.toJSONSchema(
  inlineApiCallRequestSchema,
  { target: "draft-7" },
) as JSONSchema;

/** The `target` property of {@link apiCallRequestJsonSchema}, for tool schemas composed by hand. */
export const apiCallTargetJsonSchema = (
  apiCallRequestJsonSchema as { properties: { target: Record<string, unknown> } }
).properties.target;

/**
 * What {@link makeApiCallTool} reads of an integration. The transport behind the {@link ApiCallFn}
 * owns the URL allowlist and the credential header, so the tool schema surfaced to the LLM is
 * identical across auth modes and carries no hint of how the credential is transported.
 */
export interface ApiCallMeta {
  /** Scoped package name (e.g. `@appstrate/gmail`). */
  name: string;
}

/**
 * Public type for api_call arguments. Structurally compatible with
 * `z.infer<typeof apiCallRequestSchema>` plus a `Uint8Array` variant
 * on `body` (for programmatic callers who already have bytes in memory —
 * this variant cannot be expressed in JSON Schema and is not surfaced to
 * the LLM).
 */
export type ApiCallRequest = Omit<z.infer<typeof apiCallRequestSchema>, "body"> & {
  /**
   * Request body. Either raw bytes / string (forwarded verbatim), a
   * file reference that the transport resolves before dispatch, or a
   * base64-encoded inline binary payload (for computed/in-memory bytes
   * up to {@link MAX_REQUEST_BODY_SIZE}).
   */
  body?: z.infer<typeof requestBodySchema> | Uint8Array;
};

/**
 * Discriminated union for response bodies surfaced to the LLM:
 *   - `text`   — UTF-8 text payloads (JSON, XML, plain text…)
 *   - `inline` — small binary payloads, base64-encoded
 *   - `file`   — large or `responseMode.toFile`-routed bodies materialized on disk
 *
 * The encoding is explicit on `inline` (always `base64`) so consumers
 * never have to guess.
 *
 * `truncated` signals that the sidecar capped the upstream response at
 * `MAX_RESPONSE_SIZE` (or the agent-requested `maxInlineBytes`). When
 * `truncated` is `true`, `truncatedSize` carries the byte length of the
 * truncated payload so the LLM can report partial data faithfully. The
 * `file` variant is never truncated — bytes are always streamed in full.
 */
export type ApiCallResponseBody =
  | {
      kind: "text";
      text: string;
      /** When `true`, the sidecar capped the upstream response. Absent means `false`. */
      truncated?: true;
      truncatedSize?: number;
    }
  | {
      kind: "inline";
      data: string;
      encoding: "base64";
      mimeType: string;
      /**
       * When `true`, the `mimeType` was determined by file-type content
       * sniffing rather than the upstream Content-Type header. Only set
       * when the declared type was absent or `application/octet-stream`.
       */
      mimeTypeSniffed?: true;
      size: number;
      /** When `true`, the sidecar capped the upstream response. Absent means `false`. */
      truncated?: true;
      truncatedSize?: number;
    }
  | {
      kind: "file";
      path: string;
      size: number;
      mimeType: string;
      /**
       * When `true`, the `mimeType` was determined by file-type content
       * sniffing rather than the upstream Content-Type header.
       */
      mimeTypeSniffed?: true;
      sha256: string;
    };

export interface ApiCallResponse {
  status: number;
  headers: Record<string, string>;
  body: ApiCallResponseBody;
}

/**
 * Per-call execution context forwarded to the resolver from the Tool
 * `execute()` wrapper. Carries the ambient run state the resolver needs
 * to materialize file-backed bodies safely (workspace, toolCallId for
 * deterministic auto-spill paths, abort signal).
 */
export interface ApiCallContext {
  workspace: string;
  toolCallId: string;
  signal: AbortSignal;
}

/**
 * Transport callback. Resolver implementations close over whatever
 * credential / transport state they need and hand this callback to
 * {@link makeApiCallTool}. The tool wrapper passes the ambient
 * {@link ApiCallContext} alongside the request so the resolver can
 * resolve workspace-relative paths and auto-spill large responses.
 */
export type ApiCallFn = (req: ApiCallRequest, ctx: ApiCallContext) => Promise<ApiCallResponse>;

/**
 * Returns true when the body can be re-resolved from scratch for a retry.
 * `ReadableStream` bodies are not reproducible — the caller has already
 * consumed the stream. All other variants can be re-passed to
 * `resolveBodyForFetch` to produce fresh bytes/stream.
 */
export function isReproducibleBody(body: ApiCallRequest["body"]): boolean {
  if (body == null || typeof body === "string") return true;
  if (body instanceof Uint8Array) return true; // caller still holds the reference
  if (
    typeof body === "object" &&
    ("fromFile" in body || "fromBytes" in body || "multipart" in body)
  )
    return true;
  return false; // ReadableStream or other non-serialisable value
}

/**
 * Set the transport control headers of the CLI's call to the platform's
 * `/api/credential-proxy/proxy` route ({@link RemoteAppstrateIntegrationResolver}).
 * A run the platform executes calls its `api_call` in-process and bypasses it.
 * These headers belong to the transport: any copy already in `headers` is replaced.
 *  - `wantsFile` → `X-Stream-Response: 1` (server pipes the response as a stream).
 *  - otherwise → `X-Max-Response-Size: <cap>` when the agent asked for a larger inline payload.
 *  - `isStreamingBody` → `X-Stream-Request: 1`, and `Content-Length` from `bodySize` when known
 *    (the server enforces the 100 MB cap up-front); unknown, the body goes chunked.
 */
export function applyTransportHeaders(
  headers: Headers,
  opts: {
    wantsFile: boolean;
    isStreamingBody: boolean;
    bodySize?: number;
    maxInlineBytes?: number;
  },
): Headers {
  // fetch measures a buffered body itself; a stream's length is only ever `bodySize`.
  for (const name of [
    "content-length",
    "x-stream-request",
    "x-stream-response",
    "x-max-response-size",
  ]) {
    headers.delete(name);
  }
  if (opts.wantsFile) {
    headers.set("X-Stream-Response", "1");
  } else if (typeof opts.maxInlineBytes === "number" && opts.maxInlineBytes > 0) {
    headers.set(
      "X-Max-Response-Size",
      String(Math.min(opts.maxInlineBytes, ABSOLUTE_MAX_RESPONSE_SIZE)),
    );
  }
  if (opts.isStreamingBody) {
    headers.set("X-Stream-Request", "1");
    if (opts.bodySize !== undefined) headers.set("Content-Length", String(opts.bodySize));
  }
  return headers;
}

export interface MakeApiCallToolOptions {
  /** Tool name override. Defaults to `<sluggedIntegrationName>_call`. */
  toolName?: string;
  /** Description override. */
  description?: string;
  /** Stable per-call event shape emitted through ctx.emit. */
  emitApiCallEvent?: boolean;
}

/**
 * Build a `Tool` exposing a typed credentialled-call surface to the LLM.
 * Agents see `{ns}__api_call(method, target, headers?, body?, responseMode?)`
 * rather than a free-form `curl` invocation — same observability for
 * every resolver, no prompt-level knowledge of the transport. The caller
 * passes `toolName` to set the surfaced name (integrations use
 * `{ns}__api_call`); the default falls back to `<slug>_call`.
 */
export function makeApiCallTool(
  meta: ApiCallMeta,
  call: ApiCallFn,
  opts: MakeApiCallToolOptions = {},
): Tool {
  const toolName = opts.toolName ?? defaultApiCallToolName(meta.name);
  const description =
    opts.description ??
    `Call the ${meta.name} integration. Supply method, target URL, optional headers/body, and responseMode. ` +
      `Pass binary uploads via { fromFile } and route binary downloads via responseMode.toFile — ` +
      `inline bytes are decoded as text and bloat the LLM context.`;

  // Generate the JSON schema from the Zod definition — single source of
  // truth, computed once at module load via apiCallRequestJsonSchema.
  const parameters = apiCallRequestJsonSchema;

  const emit = opts.emitApiCallEvent ?? true;

  return {
    name: toolName,
    description,
    parameters,
    async execute(args, ctx: ToolContext): Promise<ToolResult> {
      // Validate args with Zod before casting to ApiCallRequest.
      // Note: Uint8Array bodies are valid at the TypeScript level but
      // cannot arrive from the LLM (JSON has no binary type) — the Zod
      // schema covers every variant the LLM can produce.
      const parsed = apiCallRequestSchema.safeParse(args);
      if (!parsed.success) {
        throw new ResolverError("RESOLVER_BODY_INVALID", invalidApiCallArguments(parsed.error));
      }
      const req: ApiCallRequest = parsed.data;

      const callCtx: ApiCallContext = {
        workspace: ctx.workspace,
        toolCallId: ctx.toolCallId ?? `tc_${Math.random().toString(36).slice(2, 10)}`,
        signal: ctx.signal,
      };

      const started = Date.now();
      let response: ApiCallResponse;
      try {
        response = await call(req, callCtx);
      } catch (err) {
        if (emit) {
          ctx.emit({
            type: "api_call.called",
            timestamp: Date.now(),
            runId: ctx.runId,
            toolCallId: ctx.toolCallId,
            integrationId: meta.name,
            method: req.method,
            target: req.target,
            status: 0,
            durationMs: Date.now() - started,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        throw err;
      }

      if (emit) {
        ctx.emit({
          type: "api_call.called",
          timestamp: Date.now(),
          runId: ctx.runId,
          toolCallId: ctx.toolCallId,
          integrationId: meta.name,
          method: req.method,
          target: req.target,
          status: response.status,
          durationMs: Date.now() - started,
        });
      }

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              status: response.status,
              headers: response.headers,
              body: response.body,
            }),
          },
        ],
        ...(response.status >= 400 ? { isError: true } : {}),
      };
    },
  };
}

/**
 * Canonical slug applied to a package id before forming a default tool
 * name. Strips a leading `@` and replaces any non-word character with `_`
 * so scoped package ids like `@appstrate/gmail` become safe tool
 * identifiers.
 *
 * Module-private: its only caller is {@link defaultApiCallToolName} just
 * below, which {@link makeApiCallTool} uses to derive a tool name when the
 * caller passes no explicit `toolName`. The integration resolvers always pass
 * `{ns}__api_call`, so that fallback mostly serves tests.
 */
function slugifyIntegrationId(integrationId: string): string {
  return integrationId.replace(/^@/, "").replace(/[^a-zA-Z0-9_]/g, "_");
}

/**
 * The default tool name {@link makeApiCallTool} registers for a given
 * integration id. Internal: only consumed inside this file.
 */
function defaultApiCallToolName(integrationId: string): string {
  return `${slugifyIntegrationId(integrationId)}_call`;
}

/**
 * Absolute roots beyond the workspace under which `{ fromFile }` and
 * `responseMode.toFile` paths are permitted to resolve. The workspace
 * itself is always the primary root; this list adds the scratch
 * directories the agent can legitimately write to before uploading.
 *
 * `/tmp` is included because every agent that writes a file then
 * uploads it via `api_call` defaults to `/tmp/output.xlsx` (Python
 * `tempfile`, bash `mktemp`, …). These roots apply to a loop running
 * beside its workspace on one machine (`appstrate run`), whose resolver
 * reads the file in the loop's own process. A loop whose workspace sits
 * in a sandbox reads files through its workspace port, never through
 * these roots.
 */
const ABSOLUTE_ALLOWED_ROOTS: readonly string[] = ["/tmp"];

/**
 * Realpath `p`, falling back to its lexical absolute form if the path
 * doesn't exist. Used to canonicalize the allowed roots once at the
 * start of every {@link resolveSafePath} call.
 */
async function realpathOrAbs(p: string): Promise<string> {
  const abs = nodePath.resolve(p);
  try {
    return await fsPromises.realpath(abs);
  } catch {
    return abs;
  }
}

/**
 * Canonicalize the workspace and {@link ABSOLUTE_ALLOWED_ROOTS} into a
 * deduplicated list of realpaths. The workspace is always position 0 —
 * relative paths resolve under it.
 *
 * Realpath is required because on macOS `/tmp` is a symlink to
 * `/private/tmp`; a lexical-only comparison would treat resolved
 * descendants (which come back through realpath) as outside the root.
 */
async function getAllowedRoots(workspace: string): Promise<readonly string[]> {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const r of [workspace, ...ABSOLUTE_ALLOWED_ROOTS]) {
    const real = await realpathOrAbs(r);
    if (!seen.has(real)) {
      seen.add(real);
      out.push(real);
    }
  }
  return out;
}

function isUnderAnyRoot(candidate: string, roots: readonly string[]): boolean {
  return roots.some((root) => {
    if (candidate === root) return true;
    const withSep = root.endsWith(nodePath.sep) ? root : root + nodePath.sep;
    return candidate.startsWith(withSep);
  });
}

/**
 * Canonicalize an input path. Existing paths are realpathed end-to-end
 * (so symlinks land at their true target); for non-existent paths the
 * closest existing ancestor is realpathed and the unresolved suffix is
 * reattached, so write-targets get the same canonical treatment.
 *
 * Authorization is decided by {@link isUnderAnyRoot} on the returned
 * value; symlink-aware diagnostics are computed at the call site by
 * comparing the result to the lexical candidate.
 */
async function canonicalizePath(candidate: string): Promise<string> {
  try {
    return await fsPromises.realpath(candidate);
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code !== "ENOENT") throw err;
  }
  // Walk up to the closest existing ancestor, realpath it, reattach
  // the unresolved suffix. `path.resolve` has already collapsed `..`
  // segments in the candidate, so the lexical form is canonical for
  // ancestors that don't exist either.
  let cursor = candidate;
  let suffix = "";
  while (true) {
    const parent = nodePath.dirname(cursor);
    if (parent === cursor) return candidate; // fully synthetic chain
    suffix = nodePath.join(nodePath.basename(cursor), suffix);
    cursor = parent;
    try {
      const realParent = await fsPromises.realpath(cursor);
      return nodePath.join(realParent, suffix);
    } catch (innerErr) {
      const ie = innerErr as NodeJS.ErrnoException;
      if (ie.code === "ENOENT") continue;
      throw innerErr;
    }
  }
}

/**
 * Resolve a path safely under one of the allowed roots — primarily the
 * workspace, secondarily the container-private scratch dirs declared in
 * {@link ABSOLUTE_ALLOWED_ROOTS} (currently `/tmp`).
 *
 * Behavior:
 *  - Relative paths (e.g. `"output.xlsx"`) resolve under the workspace.
 *  - Absolute paths (e.g. `"/tmp/output.xlsx"`) are accepted only if
 *    they canonicalize under one of the allowed roots.
 *  - Parent-traversal (`"../etc/passwd"`) is rejected: `path.resolve`
 *    collapses `..` segments and the result trips the root check.
 *  - Symlink escape (a path that exists but realpath-s outside every
 *    allowed root) is rejected.
 *
 * Throws {@link ResolverError} with `RESOLVER_PATH_OUTSIDE_ALLOWED_ROOTS`
 * (or `RESOLVER_PATH_INVALID`) on violation. The error message names
 * the offending path, the resolved canonical path, and the allowed
 * roots so the agent can self-correct without trial and error.
 *
 * Used by both the request-body `{ fromFile }` resolver and the
 * response-body `responseMode.toFile` writer.
 */
export async function resolveSafePath(workspace: string, relative: string): Promise<string> {
  if (typeof relative !== "string" || relative.length === 0) {
    throw new ResolverError(
      "RESOLVER_PATH_INVALID",
      `resolveSafePath: path must be a non-empty string`,
      { workspace, relative },
    );
  }
  const roots = await getAllowedRoots(workspace);
  const wsRoot = roots[0]!;
  const candidate = nodePath.isAbsolute(relative)
    ? nodePath.resolve(relative)
    : nodePath.resolve(wsRoot, relative);
  const canonical = await canonicalizePath(candidate);
  if (!isUnderAnyRoot(canonical, roots)) {
    const viaSymlink = canonical !== candidate;
    throw new ResolverError(
      "RESOLVER_PATH_OUTSIDE_ALLOWED_ROOTS",
      formatOutsideRootsError(relative, canonical, roots, viaSymlink),
      { workspace, relative, resolved: canonical, allowedRoots: roots, viaSymlink },
    );
  }
  return canonical;
}

function formatOutsideRootsError(
  relative: string,
  resolved: string,
  roots: readonly string[],
  viaSymlink: boolean,
): string {
  const extraRoots = roots.slice(1).join(", ");
  const suffix = extraRoots ? ` or an absolute path under ${extraRoots}` : "";
  // Generic "path" rather than "fromFile" — this same resolver gates
  // `{ fromFile }` uploads, `responseMode.toFile` writes, and multipart
  // file parts. The structured `details` payload carries the call-site
  // context for callers that need to distinguish.
  return (
    `path ${viaSymlink ? "resolves through a symlink to a target" : "resolved"} outside the allowed roots.\n` +
    `  got:      ${JSON.stringify(relative)}\n` +
    `  resolved: ${resolved}\n` +
    `  allowed:  ${roots.join(", ")}\n` +
    `  hint:     pass a workspace-relative path (e.g. "output.xlsx")${suffix}.`
  );
}

/**
 * Resolve an OUTPUT path safely. Delegates root-membership and
 * traversal checks to {@link resolveSafePath}, then refuses to write
 * through a pre-existing symlink at the destination — guards against an
 * attacker pre-placing a symlink to redirect writes outside the
 * destination dir.
 *
 * ENOENT on the file itself is fine (we are creating it); any other
 * lstat error is re-thrown.
 *
 * Throws {@link ResolverError} with `RESOLVER_PATH_SYMLINK_REFUSED` for
 * the symlink case, or `RESOLVER_PATH_OUTSIDE_ALLOWED_ROOTS` /
 * `RESOLVER_PATH_INVALID` for root violations propagated from
 * {@link resolveSafePath}.
 */
async function resolveSafeOutputPath(workspace: string, rel: string): Promise<string> {
  const absPath = await resolveSafePath(workspace, rel);
  try {
    const stat = await fsPromises.lstat(absPath);
    if (stat.isSymbolicLink()) {
      throw new ResolverError(
        "RESOLVER_PATH_SYMLINK_REFUSED",
        `Refusing to write through symlink: ${rel}`,
        { workspace, rel, resolved: absPath },
      );
    }
  } catch (err) {
    if (err instanceof ResolverError) throw err;
    // ENOENT is fine — we are creating a new file.
    const e = err as NodeJS.ErrnoException;
    if (e.code !== "ENOENT") throw err;
  }
  return absPath;
}

/**
 * Resolve and stat a path in a single step, refusing symlinks at the
 * final path (in addition to the root-membership check performed by
 * {@link resolveSafePath}).
 *
 * Using a single helper eliminates the TOCTOU window that would exist
 * if callers independently called `resolveSafePath` then `lstat` — the
 * stat here is of the same resolved path returned by the function.
 *
 * Throws {@link ResolverError} with `RESOLVER_PATH_SYMLINK_REFUSED` for
 * the symlink case, or `RESOLVER_PATH_OUTSIDE_ALLOWED_ROOTS` /
 * `RESOLVER_PATH_INVALID` for root violations propagated from
 * {@link resolveSafePath}.
 */
export async function resolveSafeFile(
  workspace: string,
  rel: string,
): Promise<{ absPath: string; stat: import("node:fs").Stats }> {
  const absPath = await resolveSafePath(workspace, rel);
  const stat = await fsPromises.lstat(absPath);
  if (stat.isSymbolicLink()) {
    throw new ResolverError("RESOLVER_PATH_SYMLINK_REFUSED", `Refusing to follow symlink: ${rel}`, {
      workspace,
      rel,
      resolved: absPath,
    });
  }
  return { absPath, stat };
}

/**
 * Resolve an existing file strictly inside the workspace. Unlike
 * {@link resolveSafeFile}, this intentionally does not admit the shared
 * container scratch roots such as `/tmp`, and it rejects absolute paths even
 * when they happen to point back into the workspace. Use this for tool
 * contracts that explicitly promise a workspace-relative path.
 */
export async function resolveWorkspaceFile(
  workspace: string,
  rel: string,
): Promise<{ absPath: string; stat: import("node:fs").Stats }> {
  if (typeof rel !== "string" || rel.length === 0) {
    throw new ResolverError(
      "RESOLVER_PATH_INVALID",
      "resolveWorkspaceFile: path must be a non-empty string",
      { workspace, relative: rel },
    );
  }

  const wsRoot = await realpathOrAbs(workspace);
  if (nodePath.isAbsolute(rel)) {
    throw new ResolverError(
      "RESOLVER_PATH_OUTSIDE_ALLOWED_ROOTS",
      `path must be workspace-relative.\n  got:     ${JSON.stringify(rel)}\n  allowed: ${wsRoot}`,
      { workspace, relative: rel, allowedRoots: [wsRoot] },
    );
  }

  const candidate = nodePath.resolve(wsRoot, rel);
  const canonical = await canonicalizePath(candidate);
  if (!isUnderAnyRoot(canonical, [wsRoot])) {
    const viaSymlink = canonical !== candidate;
    throw new ResolverError(
      "RESOLVER_PATH_OUTSIDE_ALLOWED_ROOTS",
      formatOutsideRootsError(rel, canonical, [wsRoot], viaSymlink),
      { workspace, relative: rel, resolved: canonical, allowedRoots: [wsRoot], viaSymlink },
    );
  }

  const stat = await fsPromises.lstat(canonical);
  if (stat.isSymbolicLink()) {
    throw new ResolverError("RESOLVER_PATH_SYMLINK_REFUSED", `Refusing to follow symlink: ${rel}`, {
      workspace,
      rel,
      resolved: canonical,
    });
  }
  return { absPath: canonical, stat };
}

export interface ResolveBodyStreamOptions {
  allowFromFile?: boolean;
  /**
   * Workspace root used to resolve `{ fromFile }` references. Required
   * when `allowFromFile` is true — the resolver refuses references that
   * resolve outside this directory.
   */
  workspace?: string;
  /**
   * When true, `{ fromFile }` references larger than
   * {@link STREAMING_THRESHOLD} are returned as a `ReadableStream`
   * instead of being read into memory. The caller must then pass the
   * stream as `body` with `duplex: "half"` to fetch. Files above
   * {@link MAX_STREAMED_BODY_SIZE} are still rejected up front.
   *
   * When false (default), the runtime buffers the file in memory up
   * to {@link MAX_REQUEST_BODY_SIZE} — preserving 401-refresh-and-retry
   * semantics on the transport.
   */
  allowStreaming?: boolean;
}

/**
 * Result of {@link resolveBodyForFetch} when streaming is enabled. Two
 * cases:
 *  - `bytes`: small payloads (or string bodies) — pass to fetch as-is.
 *  - `stream`: large `{ fromFile }` references — pass to fetch with
 *    `duplex: "half"`. `size` is included so the caller can set
 *    Content-Length explicitly (some upstreams require it).
 */
export type ResolvedRequestBody =
  | { kind: "bytes"; bytes: string | Uint8Array<ArrayBuffer> | undefined; contentType?: string }
  | { kind: "stream"; stream: ReadableStream<Uint8Array>; size: number };

/**
 * Materialise a request body into a `BodyInit`-compatible value.
 * Handles the three shapes accepted by {@link ApiCallRequest.body}:
 * strings (optionally transformed — e.g. placeholder substitution by
 * the local resolver), raw bytes (pass-through), and file references
 * (only resolved when `allowFromFile` is true; sidecar-based transports
 * disallow them since the sidecar has no workspace access).
 *
 * `{ fromFile }` resolution is workspace-rooted via
 * {@link resolveSafePath} and refuses absolute paths, parent-traversal,
 * and symlinks whose target escapes the workspace. Pre-checks file size
 * against {@link MAX_REQUEST_BODY_SIZE} so the runtime surfaces a typed
 * error instead of letting the sidecar return 413.
 */

/**
 * Build a multipart/form-data body from a mixed array of text fields,
 * workspace file references, and inline base64 bytes. Returns the
 * serialised bytes together with the correct `Content-Type` header value
 * (including the boundary) so callers can forward it verbatim to the
 * upstream.
 *
 * The total unencoded size of all parts is checked against
 * {@link MAX_REQUEST_BODY_SIZE}. Attempting to exceed this limit
 * throws {@link ResolverError} `RESOLVER_BODY_TOO_LARGE`. For larger
 * uploads agents must use a single `{ fromFile }` body instead.
 *
 * Path safety (no traversal, no symlinks) is delegated to
 * {@link resolveSafeFile} — the same rules as for `{ fromFile }` bodies.
 */
async function buildMultipartBytes(
  parts: NonNullable<Extract<ApiCallRequest["body"], { multipart: unknown }>["multipart"]>,
  workspace: string,
): Promise<{ bytes: Uint8Array<ArrayBuffer>; contentType: string }> {
  const fd = new FormData();
  let totalSize = 0;

  for (const part of parts) {
    if ("value" in part) {
      // Plain text field — byte-count via Buffer.byteLength so multi-byte
      // Unicode characters (emoji, CJK, …) are counted correctly. When the
      // caller supplies an explicit contentType (e.g. JSON metadata for
      // Drive resumable upload), wrap the value in a Blob so FormData
      // emits the correct `Content-Type` part header instead of defaulting
      // to `text/plain`.
      if (part.contentType) {
        fd.append(part.name, new Blob([part.value], { type: part.contentType }));
      } else {
        fd.append(part.name, part.value);
      }
      totalSize += Buffer.byteLength(part.value, "utf8");
    } else if ("fromFile" in part) {
      // Workspace file reference.
      const { absPath, stat } = await resolveSafeFile(workspace, part.fromFile);
      if (stat.isDirectory()) {
        throw new ResolverError(
          "RESOLVER_BODY_INVALID",
          `multipart file is a directory: ${part.fromFile}`,
        );
      }
      totalSize += stat.size;
      // Enforce the cap from the stat size BEFORE reading — otherwise a
      // multi-gigabyte file is slurped fully into memory and only then
      // rejected. `stat.size` is authoritative for a regular file (symlink
      // escape already rejected by resolveSafeFile).
      if (totalSize > MAX_REQUEST_BODY_SIZE) {
        throw new ResolverError(
          "RESOLVER_BODY_TOO_LARGE",
          `Multipart body exceeds ${MAX_REQUEST_BODY_SIZE} bytes`,
          { max: MAX_REQUEST_BODY_SIZE },
        );
      }
      const fileBytes = await fsPromises.readFile(absPath);
      const blob = new Blob([fileBytes], {
        type: part.contentType ?? "application/octet-stream",
      });
      fd.append(part.name, blob, part.filename ?? nodePath.basename(part.fromFile));
    } else {
      // Inline base64 bytes — validate and decode via shared helper.
      // Note: the per-part size check uses MAX_REQUEST_BODY_SIZE as the
      // per-part upper bound; the total across all parts is checked below.
      const decoded = decodeBase64Body(part.fromBytes, part.encoding, MAX_REQUEST_BODY_SIZE);
      totalSize += decoded.byteLength;
      const blob = new Blob([decoded], {
        type: part.contentType ?? "application/octet-stream",
      });
      // Omit filename entirely when undefined — passing `undefined` to
      // Bun's FormData serializes as the literal string "undefined" in
      // the Content-Disposition header, which is incorrect.
      if (part.filename != null) {
        fd.append(part.name, blob, part.filename);
      } else {
        fd.append(part.name, blob);
      }
    }
    // Cap check after every part type — defense in depth.
    if (totalSize > MAX_REQUEST_BODY_SIZE) {
      throw new ResolverError(
        "RESOLVER_BODY_TOO_LARGE",
        `Multipart body exceeds ${MAX_REQUEST_BODY_SIZE} bytes`,
        { max: MAX_REQUEST_BODY_SIZE },
      );
    }
  }

  // Serialize FormData to bytes. The Response constructor computes the
  // multipart boundary and writes the correct Content-Type header.
  const tempResp = new Response(fd);
  const contentType = tempResp.headers.get("content-type");
  if (!contentType) {
    throw new ResolverError(
      "RESOLVER_BODY_INVALID",
      "Failed to serialize multipart body: missing Content-Type with boundary",
    );
  }
  const arrayBuffer = await tempResp.arrayBuffer();
  return { bytes: toArrayBufferUint8(new Uint8Array(arrayBuffer)), contentType };
}

/**
 * Serialize an inline multipart body (text fields and inline bytes) to bytes, with the
 * `Content-Type` carrying its boundary. The total unencoded size is checked against `maxBytes`.
 */
export async function serializeInlineMultipart(
  body: InlineMultipartBody,
  maxBytes: number,
): Promise<{ bytes: Uint8Array<ArrayBuffer>; contentType: string }> {
  const fd = new FormData();
  let totalSize = 0;
  for (const part of body.multipart) {
    if ("value" in part) {
      fd.append(
        part.name,
        part.contentType ? new Blob([part.value], { type: part.contentType }) : part.value,
      );
      totalSize += Buffer.byteLength(part.value, "utf8");
    } else {
      const decoded = decodeBase64Body(part.fromBytes, part.encoding, maxBytes);
      totalSize += decoded.byteLength;
      const blob = new Blob([decoded], { type: part.contentType ?? "application/octet-stream" });
      // An undefined filename would serialize as the literal "undefined".
      if (part.filename != null) fd.append(part.name, blob, part.filename);
      else fd.append(part.name, blob);
    }
    if (totalSize > maxBytes) {
      throw new ResolverError(
        "RESOLVER_BODY_TOO_LARGE",
        `Multipart body exceeds ${maxBytes} bytes`,
        {
          max: maxBytes,
        },
      );
    }
  }
  const serialized = new Response(fd);
  const contentType = serialized.headers.get("content-type");
  if (!contentType) {
    throw new ResolverError(
      "RESOLVER_BODY_INVALID",
      "Failed to serialize multipart body: missing Content-Type with boundary",
    );
  }
  return { bytes: toArrayBufferUint8(new Uint8Array(await serialized.arrayBuffer())), contentType };
}

/**
 * Validate and decode a base64-encoded body string.
 * Accepts only standard base64 (RFC 4648 §4, alphabet `+/`).
 * URL-safe base64 (`-_`) and MIME-folded base64 (with whitespace/newlines)
 * are not accepted. Throws {@link ResolverError} on invalid input or
 * when the decoded size exceeds `maxSize`.
 */
function decodeBase64Body(
  fromBytes: string,
  encoding: string,
  maxSize: number,
): Uint8Array<ArrayBuffer> {
  if (encoding !== "base64") {
    throw new ResolverError("RESOLVER_BODY_INVALID", `Unsupported fromBytes encoding: ${encoding}`);
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(fromBytes)) {
    throw new ResolverError("RESOLVER_BODY_INVALID", "Invalid base64 in fromBytes");
  }
  let decoded: Uint8Array<ArrayBuffer>;
  try {
    // `new Uint8Array(arrayLike)` allocates a fresh ArrayBuffer (vs
    // `Uint8Array.from(Buffer)` whose buffer type widens to
    // ArrayBufferLike under TS 5.7+, which DOM-aware consumers like
    // `apps/web` reject when passed to `new Blob([...])`).
    const buf = Buffer.from(fromBytes, "base64");
    decoded = new Uint8Array(buf.byteLength);
    decoded.set(buf);
  } catch (err) {
    // `undefined` is the `details` bag: `cause` belongs in the 4th argument
    // (`ErrorOptions`), which is what sets `error.cause` and lets
    // `formatErrorChain` walk it. Passed positionally as `details` it was
    // serialized onto the wire as `details.cause` instead, and `error.cause`
    // stayed unset while ESLint's `preserve-caught-error` read as satisfied.
    throw new ResolverError("RESOLVER_BODY_INVALID", "Invalid base64 in fromBytes", undefined, {
      cause: err,
    });
  }
  if (decoded.byteLength > maxSize) {
    throw new ResolverError("RESOLVER_BODY_TOO_LARGE", `fromBytes exceeds ${maxSize} bytes`, {
      size: decoded.byteLength,
      max: maxSize,
    });
  }
  return decoded;
}

/**
 * Resolve an `ApiCallRequest["body"]` into a fetch-ready body. When
 * `allowStreaming` is set AND the body is a `{ fromFile }` reference
 * pointing at a file larger than {@link STREAMING_THRESHOLD}, returns a
 * `ReadableStream` that reads the file lazily from disk; otherwise
 * returns the materialised bytes.
 *
 * The streaming path uses `Bun.file(path).stream()` when running under
 * Bun (preferred) and falls back to `fs.createReadStream` wrapped as a
 * web `ReadableStream` otherwise. Files above
 * {@link MAX_STREAMED_BODY_SIZE} are rejected client-side with
 * {@link ResolverError.code} `RESOLVER_BODY_TOO_LARGE` so an oversized
 * upload never opens a socket.
 *
 * Path safety, symlink refusal, and workspace rooting all flow through
 * the same {@link resolveSafeFile} + lstat pipeline.
 */
export async function resolveBodyForFetch(
  body: ApiCallRequest["body"],
  opts: ResolveBodyStreamOptions = {},
): Promise<ResolvedRequestBody> {
  if (body === undefined || body === null) {
    return { kind: "bytes", bytes: undefined };
  }
  if (typeof body === "string") {
    return { kind: "bytes", bytes: body };
  }
  if (body instanceof Uint8Array) {
    return { kind: "bytes", bytes: toArrayBufferUint8(body) };
  }
  if (typeof body === "object" && body !== null && "multipart" in body) {
    if (!opts.allowFromFile) {
      throw new ResolverError(
        "RESOLVER_BODY_REFERENCE_FORBIDDEN",
        `resolveBodyForFetch: { multipart } body requires workspace access for file parts; pass allowFromFile`,
      );
    }
    if (!opts.workspace) {
      throw new ResolverError(
        "RESOLVER_MISSING_REQUIRED",
        `resolveBodyForFetch: { multipart } resolution requires a workspace`,
      );
    }
    const { bytes, contentType } = await buildMultipartBytes(body.multipart, opts.workspace);
    return { kind: "bytes", bytes, contentType } as ResolvedRequestBody;
  }
  if (typeof body === "object" && body !== null && "fromBytes" in body) {
    const decoded = decodeBase64Body(body.fromBytes, body.encoding, MAX_REQUEST_BODY_SIZE);
    return { kind: "bytes", bytes: toArrayBufferUint8(decoded) };
  }
  if (!opts.allowFromFile) {
    throw new ResolverError(
      "RESOLVER_BODY_REFERENCE_FORBIDDEN",
      `resolveBodyForFetch: { fromFile: "${body.fromFile}" } body references need workspace access; pass a string/bytes body or use a resolver with allowFromFile`,
      { fromFile: body.fromFile },
    );
  }
  if (!opts.workspace) {
    throw new ResolverError(
      "RESOLVER_MISSING_REQUIRED",
      `resolveBodyForFetch: { fromFile } resolution requires a workspace; resolver did not pass one`,
      { fromFile: body.fromFile },
    );
  }
  const { absPath: safePath, stat: lst } = await resolveSafeFile(opts.workspace, body.fromFile);
  // Streaming path: file size > threshold AND caller opted in. Hard
  // cap at MAX_STREAMED_BODY_SIZE — beyond that the upload is refused
  // before any bytes hit the wire.
  if (opts.allowStreaming && lst.size > STREAMING_THRESHOLD) {
    if (lst.size > MAX_STREAMED_BODY_SIZE) {
      throw new ResolverError(
        "RESOLVER_BODY_TOO_LARGE",
        `resolveBodyForFetch: ${JSON.stringify(body.fromFile)} is ${lst.size} bytes; streaming max is ${MAX_STREAMED_BODY_SIZE}`,
        { fromFile: body.fromFile, size: lst.size, max: MAX_STREAMED_BODY_SIZE },
      );
    }
    const stream = await openFileReadStream(safePath);
    return { kind: "stream", stream, size: lst.size };
  }
  // Buffered path: same hard cap as the streaming variant.
  if (lst.size > MAX_REQUEST_BODY_SIZE) {
    throw new ResolverError(
      "RESOLVER_BODY_TOO_LARGE",
      `resolveBodyForFetch: ${JSON.stringify(body.fromFile)} is ${lst.size} bytes; max is ${MAX_REQUEST_BODY_SIZE}`,
      { fromFile: body.fromFile, size: lst.size, max: MAX_REQUEST_BODY_SIZE },
    );
  }
  return { kind: "bytes", bytes: toArrayBufferUint8(await fsPromises.readFile(safePath)) };
}

/**
 * Open a file as a web `ReadableStream<Uint8Array>` suitable for use
 * with fetch + `duplex: "half"`. Prefers `Bun.file().stream()` when
 * running under Bun; falls back to `node:fs.createReadStream` wrapped
 * via the standard `Readable.toWeb` adapter otherwise.
 */
async function openFileReadStream(absPath: string): Promise<ReadableStream<Uint8Array>> {
  const bunGlobal = (
    globalThis as { Bun?: { file: (p: string) => { stream: () => ReadableStream<Uint8Array> } } }
  ).Bun;
  if (bunGlobal && typeof bunGlobal.file === "function") {
    return bunGlobal.file(absPath).stream();
  }
  const fs = await import("node:fs");
  const { Readable } = await import("node:stream");
  const node = fs.createReadStream(absPath);
  return Readable.toWeb(node) as unknown as ReadableStream<Uint8Array>;
}

function toArrayBufferUint8(source: Uint8Array): Uint8Array<ArrayBuffer> {
  if (
    source.buffer instanceof ArrayBuffer &&
    source.byteOffset === 0 &&
    source.byteLength === source.buffer.byteLength
  ) {
    return source as Uint8Array<ArrayBuffer>;
  }
  const copy = new Uint8Array(source.byteLength);
  copy.set(source);
  return copy;
}

/**
 * Whitelist of MIME types we are willing to decode as UTF-8 text. Every
 * other Content-Type is treated as binary and base64-encoded. `application/octet-stream`
 * with a body that happens to be ASCII MUST come back as inline bytes,
 * not text.
 *
 * The media-type policy itself lives in `@appstrate/afps-shared/mime`
 * ({@link isTextShapedMime}), which the platform MIME policy, the sidecar's
 * `api_call` classifier and `@appstrate/core/mime` all delegate to. It used to
 * be hand-copied into this file, because `afps-runtime` deliberately carries no
 * dependency on core — but afps-shared IS a dependency here, so the copy no
 * longer buys anything. It drifted three times while a parity test guarded it,
 * once classifying XLSX as XML and corrupting every OOXML download; that test
 * is gone with the copy, since a parity test over a single source asserts
 * nothing. Add formats in `@appstrate/afps-shared/mime`.
 *
 * This wrapper adds exactly ONE rule on top of the shared predicate, and that
 * rule is specific to `http_call`: when the base media type says nothing —
 * `application/octet-stream`, or a header carrying only parameters — an
 * explicit `charset` parameter is taken as a declaration of textness, because
 * an upstream that bothers to declare a charset on an otherwise opaque body is
 * telling us it is text. The shared predicate is media-type-only on purpose:
 * its other consumer (upload sniff enforcement) must not let a caller talk a
 * binary past the magic-byte check by appending `; charset=utf-8`.
 *
 * The rule is deliberately gated on an ambiguous base type. It used to run
 * FIRST, ahead of the media-type check, defended by "an OOXML container carries
 * no charset" — but that is an assumption about upstream servers, not an
 * invariant: a server that blanket-appends `; charset=utf-8` to every response
 * would have flipped an XLSX onto the lossy `fatal: false` decode and destroyed
 * it, which is the exact corruption class this module exists to prevent. A
 * declared binary container now wins over any parameter.
 */
export function isTextLikeMimeType(contentType: string | null | undefined): boolean {
  if (!contentType) return false;
  const base = normalizeMime(contentType);
  if (isTextShapedMime(base)) return true;
  // Ambiguous base type only: charset is the sole signal we have.
  if (base !== "" && base !== "application/octet-stream") return false;
  return /;\s*charset=/i.test(contentType);
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const crypto = await import("node:crypto");
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

/**
 * Pipe a `ReadableStream` to disk while computing the running size +
 * sha256 hash. Uses the streaming hash interface (Node's
 * `crypto.createHash` / Bun's `Bun.CryptoHasher` are equivalent here)
 * so the digest finalises after the last chunk, no buffering required.
 *
 * Throws {@link ResolverError} `RESOLVER_BODY_TOO_LARGE` if the
 * cumulative byte count exceeds {@link MAX_STREAMED_BODY_SIZE} — guards
 * against an upstream that ignores Content-Length and dribbles bytes
 * forever.
 *
 * Respects an optional `AbortSignal` — if the signal fires mid-stream,
 * the reader is cancelled, the partial file is removed, and the
 * signal's reason is rethrown.
 *
 * Aborts cleanly on writer error: cancels the source, closes the file
 * handle, and rethrows so callers see the same error path as the
 * buffered writeFile.
 */
async function writeStreamToFile(
  source: ReadableStream<Uint8Array>,
  absPath: string,
  options: { signal?: AbortSignal; maxBytes?: number } = {},
): Promise<{ size: number; sha256: string }> {
  const crypto = await import("node:crypto");
  await fsPromises.mkdir(nodePath.dirname(absPath), { recursive: true });

  const { signal } = options;

  const hasher = crypto.createHash("sha256");
  const handle = await fsPromises.open(absPath, "w");
  let size = 0;
  const reader = source.getReader();

  // Check abort before we start — fast-path for pre-aborted signals.
  if (signal?.aborted) {
    reader.cancel(signal.reason).catch(() => {});
    try {
      await handle.close();
    } catch {
      /* ignore */
    }
    try {
      await fsPromises.unlink(absPath);
    } catch {
      /* ignore */
    }
    throw signal.reason instanceof Error ? signal.reason : new Error("aborted");
  }

  // Build an abort promise that rejects when the signal fires. This lets
  // us race each `reader.read()` against the abort so a hanging upstream
  // doesn't block the event loop indefinitely.
  let rejectOnAbort: ((reason: unknown) => void) | undefined;
  // Keep a stable handler reference so the `finally` block can actually
  // detach it. `{ once: true }` removes it only when the signal fires; on
  // the normal-completion path the listener would otherwise stay attached
  // to a long-lived signal (leak) — and `removeEventListener` with a fresh
  // closure removes nothing.
  let abortHandler: (() => void) | undefined;
  const abortPromise: Promise<never> | null = signal
    ? new Promise<never>((_resolve, reject) => {
        rejectOnAbort = reject;
        abortHandler = () =>
          reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
        signal.addEventListener("abort", abortHandler, { once: true });
      })
    : null;

  // TOCTOU re-check: the signal may have fired between fsPromises.open and the
  // addEventListener call above. addEventListener does NOT fire retroactively
  // for already-aborted signals, so we must re-check here explicitly.
  if (signal?.aborted) {
    reader.cancel(signal.reason).catch(() => {});
    await handle.close().catch(() => {});
    await fsPromises.unlink(absPath).catch(() => {});
    throw signal.reason instanceof Error ? signal.reason : new Error("aborted");
  }

  try {
    while (true) {
      const readPromise = reader.read();
      const raceResult = abortPromise
        ? await Promise.race([readPromise, abortPromise])
        : await readPromise;
      const { value, done } = raceResult;
      if (done) break;
      if (!value) continue;
      size += value.byteLength;
      if (size > MAX_STREAMED_BODY_SIZE) {
        // Drain remaining bytes from upstream and bail. Better to
        // surface a clear error than silently truncate a stream the
        // caller asked us to mirror byte-for-byte.
        await reader.cancel().catch(() => {});
        throw new ResolverError(
          "RESOLVER_BODY_TOO_LARGE",
          `writeStreamToFile: streamed response exceeded ${MAX_STREAMED_BODY_SIZE} bytes`,
          { max: MAX_STREAMED_BODY_SIZE, observed: size },
        );
      }
      hasher.update(value);
      await handle.write(value);
    }
    return { size, sha256: hasher.digest("hex") };
  } catch (err) {
    // Cancel the reader so the upstream stream is closed cleanly.
    reader.cancel(err).catch(() => {});
    // Best-effort cleanup: drop the partial file so the agent doesn't
    // pick up half-written bytes on the next call. Swallow cleanup
    // errors so the original cause surfaces.
    try {
      await handle.close();
    } catch {
      /* ignore */
    }
    try {
      await fsPromises.unlink(absPath);
    } catch {
      /* ignore */
    }
    throw err;
  } finally {
    // Silence the unhandled rejection on abortPromise if we resolved via
    // normal completion (the abort never fired).
    if (abortPromise && rejectOnAbort) {
      // Remove the listener by resolving the outer promise chain — we
      // accomplish this by attaching a no-op catch so Node/Bun doesn't
      // surface an unhandled rejection if the signal fires after we return.
      abortPromise.catch(() => {});
    }
    // Release the reader lock. Per WHATWG streams, releaseLock() is a
    // no-op when called after cancel() (which already releases it on the
    // error path), so this is safe to call unconditionally and only has
    // an effect on the success path after the stream ends naturally.
    try {
      reader.releaseLock();
    } catch {
      /* ignore — reader may already be released or closed */
    }
    if (abortHandler) signal?.removeEventListener("abort", abortHandler);
    try {
      await handle.close();
    } catch {
      /* idempotent: handle may already be closed by the catch path */
    }
  }
}

function base64Encode(bytes: Uint8Array): string {
  // Buffer is available in both Node and Bun.
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

/**
 * Attempt to determine the true MIME type of `buffer` by inspecting its
 * magic bytes (WHATWG MIME Sniffing). Only overrides generic or absent
 * Content-Types (`application/octet-stream` or empty) — if the upstream
 * already declared a specific type it is kept as-is.
 *
 * Uses `file-type` (^22) for the magic-byte lookup. Reads at most the
 * first 4 100 bytes (the library's internal look-ahead window).
 *
 * `declaredMime` MUST already be normalized ({@link normalizeMime}: parameters
 * stripped, lowercased). The ambiguity test below is an exact string compare,
 * so an un-normalized `Application/Octet-Stream` would read as a specific
 * declared type — sniffing skipped, and the mixed-case string stored as the
 * body's mime.
 *
 * Streaming responses (responseMode.toFile) are NOT sniffed by this
 * helper — bytes are written to disk before we buffer them. A future
 * improvement could sniff from the first chunk of the stream.
 */
async function maybeSniffMimeType(
  declaredMime: string,
  buffer: Uint8Array,
): Promise<{ mime: string; sniffed: boolean }> {
  // Per WHATWG MIME Sniffing: only override unknown/generic types.
  const isAmbiguous = !declaredMime || declaredMime === "application/octet-stream";
  if (!isAmbiguous) return { mime: declaredMime, sniffed: false };

  try {
    const { fileTypeFromBuffer } = await import("file-type");
    const sniffSlice = buffer.subarray(0, 4100);
    const result = await fileTypeFromBuffer(sniffSlice);
    if (!result) return { mime: declaredMime || "application/octet-stream", sniffed: false };
    return { mime: result.mime, sniffed: true };
  } catch {
    // file-type not available or sniff failed — fall back to declared type.
    return { mime: declaredMime || "application/octet-stream", sniffed: false };
  }
}

export interface SerializeFetchResponseContext {
  workspace: string;
  toolCallId: string;
  responseMode?: { toFile?: string; maxInlineBytes?: number };
  /**
   * When true, prefer streaming the response body straight to disk
   * (computing size + sha256 incrementally) instead of buffering into
   * memory. Only used when the caller has routed the response to a
   * file (`responseMode.toFile`) or auto-spill triggers — small
   * inline bodies always go through the buffered path.
   *
   * The caller is responsible for adding the `X-Stream-Response: 1`
   * header to its sidecar request so the sidecar pipes upstream bytes
   * without truncation; otherwise the buffered/truncated path applies.
   */
  streaming?: boolean;
  /**
   * Optional abort signal forwarded from the caller's {@link ApiCallContext}.
   * When the signal fires mid-stream, `writeStreamToFile` cancels the
   * stream reader and removes any partial file written so far.
   */
  signal?: AbortSignal;
}

/**
 * Serialise a `fetch` response into the spec-shaped
 * {@link ApiCallResponse} every resolver returns to the LLM.
 *
 * Read once via `arrayBuffer()` (NEVER `text()`) so binary bytes are
 * preserved end-to-end: a serializer that stringifies bytes as UTF-8
 * corrupts them. Decoding follows a strict media-type
 * whitelist (text/*, application/json, application/xml, +json/+xml/+yaml
 * suffixes — see {@link isTextLikeMimeType}); a `; charset=...` parameter is
 * NOT a whitelist entry, only a fallback consulted when the base type is
 * ambiguous (absent, or `application/octet-stream`). Everything else
 * round-trips as base64 (`inline`) or spills to a file (`file`).
 */
export async function serializeFetchResponse(
  res: Response,
  ctx: SerializeFetchResponseContext,
): Promise<ApiCallResponse> {
  const headers: Record<string, string> = {};
  res.headers.forEach((value, key) => {
    headers[key] = value;
  });

  const requestedToFileEarly = ctx.responseMode?.toFile;
  const contentTypeEarly = res.headers.get("content-type");
  const mimeTypeEarly = normalizeMime(contentTypeEarly) || "application/octet-stream";

  // Streaming response → file: write the body to disk in chunks while
  // computing size + sha256 on the fly. Avoids buffering large
  // payloads (Drive media downloads, bulk exports, …) into memory.
  // Only triggered when the caller opts in via ctx.streaming AND has
  // routed the response to a file — inline bodies always go through
  // the buffered path so the LLM sees a well-formed text/inline body.
  if (
    ctx.streaming &&
    typeof requestedToFileEarly === "string" &&
    requestedToFileEarly.length > 0 &&
    res.body
  ) {
    const safePath = await resolveSafeOutputPath(ctx.workspace, requestedToFileEarly);
    const written = await writeStreamToFile(res.body, safePath, { signal: ctx.signal });
    return {
      status: res.status,
      headers,
      body: {
        kind: "file",
        path: requestedToFileEarly,
        size: written.size,
        mimeType: mimeTypeEarly,
        sha256: written.sha256,
        // file variant: bytes are always streamed in full — never truncated
      },
    };
  }

  const arrayBuffer = await res.arrayBuffer();
  const bytes = new Uint8Array(arrayBuffer);
  const size = bytes.byteLength;
  const contentType = res.headers.get("content-type");
  const mimeType = normalizeMime(contentType) || "application/octet-stream";

  // Read truncation metadata forwarded by the sidecar. X-Truncated is
  // set when the upstream response was sliced at MAX_RESPONSE_SIZE (or
  // the caller-requested X-Max-Response-Size). X-Truncated-Size carries
  // the byte length of the truncated payload (the slice that was kept).
  const truncatedHeader = res.headers.get("x-truncated");
  const truncated = truncatedHeader?.toLowerCase() === "true";
  const truncatedSizeRaw = res.headers.get("x-truncated-size");
  // Guard against malformed header values (e.g. "abc") by checking
  // that the parsed integer is finite before accepting it.
  const parsedTruncatedSize = truncatedSizeRaw !== null ? parseInt(truncatedSizeRaw, 10) : NaN;
  const truncatedSize =
    truncated && Number.isFinite(parsedTruncatedSize) ? parsedTruncatedSize : undefined;

  const requestedToFile = ctx.responseMode?.toFile;
  const requestedInlineLimit = ctx.responseMode?.maxInlineBytes;
  // Cap at the absolute maximum and fall back to the default when the
  // agent did not specify a value. Both bounds mirror the sidecar's.
  const effectiveInlineLimit =
    requestedInlineLimit === undefined
      ? defaultInlineLimit
      : Math.min(Math.max(0, requestedInlineLimit), ABSOLUTE_MAX_RESPONSE_SIZE);

  // 1. Caller asked for a file: write there, regardless of size or mime.
  if (typeof requestedToFile === "string" && requestedToFile.length > 0) {
    const safePath = await resolveSafeOutputPath(ctx.workspace, requestedToFile);
    await fsPromises.mkdir(nodePath.dirname(safePath), { recursive: true });
    await fsPromises.writeFile(safePath, bytes);
    const sha256 = await sha256Hex(bytes);
    const { mime: finalMime, sniffed } = await maybeSniffMimeType(mimeType, bytes);
    return {
      status: res.status,
      headers,
      body: {
        kind: "file",
        path: requestedToFile,
        size,
        mimeType: finalMime,
        ...(sniffed ? { mimeTypeSniffed: true as const } : {}),
        sha256,
      },
    };
  }

  // 2. Auto-spill: response is larger than the effective inline cap.
  if (size > effectiveInlineLimit) {
    const relative = `responses/${ctx.toolCallId}.bin`;
    const safePath = await resolveSafePath(ctx.workspace, relative);
    await fsPromises.mkdir(nodePath.dirname(safePath), { recursive: true });
    await fsPromises.writeFile(safePath, bytes);
    const sha256 = await sha256Hex(bytes);
    const { mime: finalMime, sniffed } = await maybeSniffMimeType(mimeType, bytes);
    return {
      status: res.status,
      headers,
      body: {
        kind: "file",
        path: relative,
        size,
        mimeType: finalMime,
        ...(sniffed ? { mimeTypeSniffed: true as const } : {}),
        sha256,
      },
    };
  }

  // 3. Text-like Content-Type: decode UTF-8 with replacement characters
  //    on invalid bytes (`fatal: false`) — we already know the upstream
  //    declared text, so a stray byte should not crash the call.
  //    Text bodies are not sniffed — the declared type is authoritative.
  if (isTextLikeMimeType(contentType)) {
    const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    return {
      status: res.status,
      headers,
      body: {
        kind: "text",
        text,
        // Omit `truncated` entirely when false — absence means false,
        // which reduces JSON noise and keeps backward-compat cleaner.
        ...(truncated ? { truncated: true as const } : {}),
        ...(truncatedSize !== undefined && { truncatedSize }),
      },
    };
  }

  // 4. Default: small binary payload — base64-encode inline. Even if
  //    the bytes happen to be ASCII (e.g. `application/octet-stream`
  //    carrying "hello"), the strict whitelist above keeps us in the
  //    binary path so the LLM doesn't conflate the two.
  //    Attempt magic-byte sniffing to provide a more useful mimeType.
  const { mime: finalMime, sniffed } = await maybeSniffMimeType(mimeType, bytes);
  return {
    status: res.status,
    headers,
    body: {
      kind: "inline",
      data: base64Encode(bytes),
      encoding: "base64",
      mimeType: finalMime,
      ...(sniffed ? { mimeTypeSniffed: true as const } : {}),
      size,
      // Omit `truncated` entirely when false — absence means false.
      ...(truncated ? { truncated: true as const } : {}),
      ...(truncatedSize !== undefined && { truncatedSize }),
    },
  };
}
