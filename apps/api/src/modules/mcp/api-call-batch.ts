// SPDX-License-Identifier: Apache-2.0

/**
 * A `{ns}__api_call` tool's call: a batch of HTTP requests, each sent in-process to the credential
 * proxy's route (`/api/credential-proxy/proxy`) with its control headers set from the typed
 * arguments, and the answers projected into one bounded result.
 */

import { z } from "zod";
import {
  RESOURCE_BLOB_MAX_BYTES,
  type AppstrateRequestExtra,
  type CallToolResult,
} from "@appstrate/mcp-transport";
import { RESULT_NOTE_META_KEY } from "@appstrate/core/chat-contract";
import { isPlatformRequestHeader } from "@appstrate/connect/platform-request-headers";
import { mapWithConcurrency } from "@appstrate/core/map-with-concurrency";
import { normalizeMime, isRasterImageMime, isTextShapedContentType } from "@appstrate/core/mime";
import { logger } from "../../lib/logger.ts";
import { isRelayedResponse } from "../../lib/proxy-status.ts";
import {
  CREDENTIAL_STATUS_HEADER,
  credentialMember,
  parseCredentialStatus,
  type CredentialStatus,
} from "../../lib/credential-status-header.ts";
import { PROXY_CONTROL_HEADERS } from "../../services/credential-proxy/control-headers.ts";
import { isValidSessionId } from "../../services/credential-proxy/session.ts";
import { CREDENTIAL_PROXY_PATH } from "./catalog.ts";
import {
  asRecord,
  dispatchHeaders,
  jsonResult,
  trySetHeader,
  type Refusal,
} from "./tool-results.ts";
import type { Dispatch } from "./tools.ts";
import { resultBounds, type ResultBounds } from "./result-bounds.ts";

/** Where and as whom a request is dispatched. */
export interface DispatchContext {
  /** Origin the dispatched requests are addressed to. */
  origin: string;
  /** The caller's auth context, forwarded onto every dispatched request. */
  authHeaders: Headers;
  dispatch: Dispatch;
  /**
   * Set when the request authenticated with the bearer of a loop of this process (a chat turn, a
   * run): its id, which its large calls are counted for. Its results are bounded by the loops'
   * limits (`result-bounds.ts`). Absent, an external client.
   */
  loopCaller?: string;
}

/** What an integration tool's call comes back with, unless it refuses its arguments. */
export interface ToolCallOutcome {
  result: CallToolResult;
  /** The entries the result holds, for the call's event. */
  shownCount: number;
}

/**
 * Requests per call: what one tool call may hold before it answers. Every response is kept, up to
 * the caller's `maxBodyBytes` each for an external client (12.5 MiB at most), the chat's bodies
 * sharing its result instead (`result-bounds.ts`), until the result is assembled, and at
 * {@link CONCURRENCY} in flight a full batch is 17 rounds: inside an MCP client's 60 s request
 * timeout when the upstream answers within 3 s. The proxy's rate limit is the route's own and is
 * not sized here: each request is counted there, and one it refuses comes back as a
 * `rate_limited` entry.
 */
const MAX_REQUESTS = 50;
/** Requests in flight: a run's own `api_call` fan-out (`API_CALLS_IN_FLIGHT_PER_RUN`). */
const CONCURRENCY = 3;
/**
 * What one batch may take, below an MCP client's 60 s request timeout: past it nothing more is
 * sent, and a request still in flight is abandoned.
 */
const BATCH_DEADLINE_MS = 45_000;
let batchDeadlineMs = BATCH_DEADLINE_MS;

/** @internal Test-only. Shortens a batch's deadline; with no argument, restores the default. */
export function _setBatchDeadlineForTesting(ms?: number): void {
  batchDeadlineMs = ms ?? BATCH_DEADLINE_MS;
}
/** Characters kept of one projected response header. */
const MAX_HEADER_VALUE_CHARS = 2048;

/** The verbs the proxy route declares. */
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

/**
 * The framing of the dispatched request, which this layer derives from the body it builds: what a
 * request's `headers` may not carry beyond the platform's own request headers
 * (`isPlatformRequestHeader`) and the proxy's controls (`PROXY_CONTROL_HEADERS`).
 */
const DISPATCH_OWNED_HEADERS: ReadonlySet<string> = new Set(["host", "content-length"]);

/**
 * A header a request may not set: the caller's identity and context are forwarded from the MCP
 * request, and each proxy control is a typed argument (the two streaming ones are never sent: a
 * streamed response skips the buffered cap the result is read under).
 */
function isReservedHeader(lower: string): boolean {
  return (
    isPlatformRequestHeader(lower) ||
    PROXY_CONTROL_HEADERS.has(lower) ||
    DISPATCH_OWNED_HEADERS.has(lower)
  );
}

/** The upstream response headers an entry carries. Never `Set-Cookie` or a credential. */
const RESPONSE_HEADERS = [
  "content-type",
  "etag",
  "last-modified",
  "location",
  "link",
  "retry-after",
] as const;

const requestSchema = z.strictObject({
  method: z.enum(METHODS),
  target: z
    .string()
    .min(1)
    .describe(
      "Absolute URL matching one of the connection's `authorized_uris`. `{{<field>}}` anywhere in " +
        "it, a path segment or a query value included, takes that field of the connection's " +
        "credential, which you never see, ask for or type: `https://api.example.com/{{api_key}}/send`, " +
        "or `{{site_url}}/wp-json/…` where an entry writes `{$credential.site_url}`. The fields are, " +
        "on an `oauth2` auth, `access_token`; else, in `getIntegration` under " +
        "`manifest.auths.<auth_key>`, the `outputs` of `connect.login` or the `produces` of a " +
        "`connect.tool`, and with no `connect`, the properties of `credentials.schema`.",
    ),
  headers: z
    .record(z.string(), z.string())
    .optional()
    .describe(
      "Extra request headers, `{{<field>}}` filled in as in `target`. The proxy injects the " +
        "credential: Authorization, Cookie and its own control headers are refused.",
    ),
  body: z
    .union([z.string(), z.array(z.unknown()), z.record(z.string(), z.unknown())])
    .optional()
    .describe(
      "A string is sent as is (set its Content-Type yourself); an object or array is sent as " +
        "JSON, with `Content-Type: application/json` unless you set one. Refused with GET.",
    ),
  substitute_body: z
    .boolean()
    .optional()
    .describe(
      "Also fill in `{{<field>}}` in the body, for an API that takes its key there. Off by " +
        "default, so a credential never lands in a payload by accident.",
    ),
  connection_id: z
    .uuid()
    .optional()
    .describe(
      "Which of the tool's `connection_ids` to use. Required when the tool names several and its " +
        "integration also has connections of another auth.",
    ),
});

/**
 * The arguments of a `{ns}__api_call` tool for a caller of `bounds`: what the handler parses, and
 * its `input_schema`. Only `max_response_bytes` depends on the caller.
 */
const buildApiCallSchema = (bounds: ResultBounds) =>
  z.strictObject({
    requests: z
      .array(requestSchema)
      .min(1)
      .max(MAX_REQUESTS)
      .describe(`1 to ${MAX_REQUESTS} requests.`),
    session_id: z
      .string()
      .refine(isValidSessionId, "must be a UUID v4")
      .optional()
      .describe(
        "The `session_id` of a previous result, to keep that call's upstream cookies. Omit to " +
          "start a session.",
      ),
    read_as_file: z
      .boolean()
      .optional()
      .describe(
        "Read one complete file from a single GET into this tool call. Supports PDF, images and text. " +
          "No Appstrate file is created. Omit for ordinary API responses.",
      ),
    max_response_bytes: z
      .number()
      .int()
      .min(1)
      .max(bounds.maxBodyBytes)
      .optional()
      .describe(bounds.bodyCapDescription),
  });

type ApiCallRequest = z.infer<typeof requestSchema>;
export type ApiCallArguments = z.infer<ReturnType<typeof buildApiCallSchema>>;

/** One request ready to dispatch: every header it will carry already accepted by `Headers`. */
interface PreparedCall {
  method: string;
  headers: Headers;
  body?: Uint8Array<ArrayBuffer>;
}

/**
 * What one dispatch came back with: the upstream's response, the proxy's own answer, or none
 * before the batch's deadline (`sent`: it was dispatched, and may have run).
 */
type Outcome =
  | { error: Record<string, unknown> }
  | { deadline: { sent: boolean } }
  | {
      status: number;
      headers: Record<string, string>;
      contentType: string;
      bytes: Uint8Array;
      truncated: boolean;
      /** The proxy's verdict on the connection's credential, on a relayed 401 it judged. */
      credential: CredentialStatus | null;
    };

/** Bytes, so `Request` derives no Content-Type from the body: the caller's is the only one. */
function encodeBody(text: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(new TextEncoder().encode(text));
}

/**
 * The dispatch one request becomes, or the refusal of the argument that cannot be sent. The
 * caller's headers go first and may name no header this layer or the proxy owns, so the auth
 * context and the control headers written after them are the only ones the route reads.
 */
function prepareCall(
  ctx: DispatchContext,
  request: ApiCallRequest,
  index: number,
  shared: { integrationId: string; sessionId: string; maxResponseBytes: number },
): PreparedCall | Refusal {
  const at = (argument: string) => `arguments.requests[${index}].${argument}`;
  const invalid = (argument: string, error: string): Refusal => ({
    code: "invalid_argument",
    error,
    arguments: [argument],
  });

  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers ?? {})) {
    const lower = name.toLowerCase();
    if (isReservedHeader(lower)) {
      return {
        ...invalid(
          at(`headers.${name}`),
          `${name} cannot be set: the platform sets its own request headers, the proxy ` +
            "injects the connection's credential, and its controls are this tool's arguments.",
        ),
        hint: "Drop it; connection_id, session_id and substitute_body say what it meant.",
      };
    }
    if (!trySetHeader(headers, name, value)) {
      return invalid(at(`headers.${name}`), `Invalid header name or value: ${name}`);
    }
  }

  let body: Uint8Array<ArrayBuffer> | undefined;
  if (request.body !== undefined) {
    if (request.method === "GET") {
      return invalid(at("body"), `${request.method} carries no body.`);
    }
    if (typeof request.body === "string") {
      body = encodeBody(request.body);
    } else {
      body = encodeBody(JSON.stringify(request.body));
      if (!headers.has("content-type")) headers.set("content-type", "application/json");
    }
  }

  dispatchHeaders(ctx.authHeaders, headers);
  const controls: Array<[header: string, value: string | undefined, argument: string]> = [
    ["X-Integration-Id", shared.integrationId, "tool"],
    ["X-Target", request.target, at("target")],
    ["X-Connection-Id", request.connection_id, at("connection_id")],
    ["X-Session-Id", shared.sessionId, "arguments.session_id"],
    ["X-Substitute-Body", request.substitute_body ? "1" : undefined, at("substitute_body")],
    ["X-Max-Response-Size", String(shared.maxResponseBytes), "arguments.max_response_bytes"],
  ];
  for (const [header, value, argument] of controls) {
    if (value === undefined) continue;
    if (!trySetHeader(headers, header, value)) {
      return invalid(
        argument,
        `${argument} cannot be sent as written: percent-encode any character outside ASCII.`,
      );
    }
  }
  return { method: request.method, headers, ...(body ? { body } : {}) };
}

/** The proxy's own answer (an RFC 9457 problem), less the members that only restate it. */
async function proxyAnswer(response: Response): Promise<Record<string, unknown>> {
  const problem = asRecord(await response.json().catch(() => undefined));
  if (!problem) {
    return { status: response.status, code: "proxy_error", detail: "No problem document." };
  }
  const { type: _type, title: _title, instance: _instance, ...answer } = problem;
  return { ...answer, status: response.status };
}

async function dispatchCall(
  ctx: DispatchContext,
  call: PreparedCall,
  signal: AbortSignal | undefined,
): Promise<Outcome> {
  const response = await ctx.dispatch(
    new Request(new URL(CREDENTIAL_PROXY_PATH, ctx.origin).toString(), {
      method: call.method,
      headers: call.headers,
      body: call.body,
      signal,
    }),
  );
  // RFC 9209: only a response marked `received-status` is the upstream's.
  if (!isRelayedResponse(response.headers)) return { error: await proxyAnswer(response) };
  const headers: Record<string, string> = {};
  for (const name of RESPONSE_HEADERS) {
    const value = response.headers.get(name);
    if (value !== null) headers[name] = value.slice(0, MAX_HEADER_VALUE_CHARS);
  }
  return {
    status: response.status,
    headers,
    contentType: response.headers.get("content-type") ?? "",
    // Already cut by the proxy at `X-Max-Response-Size`, and held under the call's admission.
    bytes: new Uint8Array(await response.arrayBuffer()),
    truncated: response.headers.get("x-truncated") === "true",
    credential: parseCredentialStatus(response.headers.get(CREDENTIAL_STATUS_HEADER)),
  };
}

/** The bytes one code point takes inside a JSON string, as `JSON.stringify` writes it. */
function jsonCodePointBytes(code: number): number {
  if (code === 0x22 || code === 0x5c) return 2;
  // `\b`, `\t`, `\n`, `\f`, `\r`; any other control character as `\u00XX`.
  if (code < 0x20)
    return code === 8 || code === 9 || code === 10 || code === 12 || code === 13 ? 2 : 6;
  if (code < 0x80) return 1;
  if (code < 0x800) return 2;
  // A lone surrogate, written `\uXXXX`.
  if (code >= 0xd800 && code <= 0xdfff) return 6;
  return code < 0x10000 ? 3 : 4;
}

/**
 * The longest prefix of `text`, on a character boundary, whose JSON-escaped form (quotes left
 * out) takes at most `maxBytes`; `jsonBytes` is what it takes, `cut` whether characters were left
 * out.
 */
export function jsonTextHead(
  text: string,
  maxBytes: number,
): { text: string; jsonBytes: number; cut: boolean } {
  let bytes = 0;
  let end = 0;
  while (end < text.length) {
    const code = text.codePointAt(end)!;
    const size = jsonCodePointBytes(code);
    if (bytes + size > maxBytes) return { text: text.slice(0, end), jsonBytes: bytes, cut: true };
    bytes += size;
    end += code > 0xffff ? 2 : 1;
  }
  return { text, jsonBytes: bytes, cut: false };
}

/**
 * The entries of a result, in request order. Text bodies draw on one budget (the caller's
 * `resultBytes`) in that order, so a batch is bounded whatever each response's cap. `sharedCap`:
 * the proxy read each body at the batch's share of that budget.
 */
function projectOutcomes(
  outcomes: readonly Outcome[],
  resultBytes: number,
  sharedCap: boolean,
): {
  results: Record<string, unknown>[];
  failed: number;
  /**
   * The bodies the budget cut that the body-cut note does not account for: a body the proxy did
   * not cut, or one it cut that the budget then cut for want of room, the batch's share aside.
   */
  budgetCuts: number;
  /** The bodies the proxy cut at the call's `max_response_bytes`. */
  bodiesCut: number;
  deadlineReached: boolean;
} {
  let budget = resultBytes;
  let failed = 0;
  let budgetCuts = 0;
  let bodiesCut = 0;
  let deadlineReached = false;
  const results = outcomes.map((outcome, index): Record<string, unknown> => {
    if ("error" in outcome) {
      failed += 1;
      return { index, error: outcome.error };
    }
    if ("deadline" in outcome) {
      failed += 1;
      deadlineReached = true;
      return {
        index,
        error: outcome.deadline.sent
          ? {
              code: "no_answer_before_deadline",
              detail: "Sent, but not answered before the batch's deadline: it may have run.",
            }
          : { code: "not_sent", detail: "Not sent: the batch reached its deadline first." },
      };
    }
    if (outcome.status >= 400) failed += 1;
    const entry = {
      index,
      status: outcome.status,
      headers: outcome.headers,
      ...(outcome.credential ? { credential: credentialMember(outcome.credential) } : {}),
    };
    const { bytes } = outcome;
    if (outcome.truncated) bodiesCut += 1;
    if (bytes.byteLength === 0) return entry;
    if (!isTextShapedContentType(outcome.contentType)) {
      return {
        ...entry,
        note: "Non-text response body omitted.",
        bytes: bytes.byteLength,
        ...(outcome.truncated ? { truncated: true } : {}),
      };
    }
    // A body the proxy cut may end inside a character: that character is held back.
    const head = jsonTextHead(
      new TextDecoder().decode(bytes, { stream: outcome.truncated }),
      budget,
    );
    // A body the proxy cut that the budget cuts again only by its escapes (its bytes fit what was
    // left), or at the batch's share, is the body-cut note's: its advice holds for it.
    const covered = outcome.truncated && (sharedCap || bytes.byteLength <= budget);
    if (head.cut && !covered) budgetCuts += 1;
    budget -= head.jsonBytes;
    const { text } = head;
    const truncated = outcome.truncated || head.cut;
    let body: unknown = text;
    if (!truncated && outcome.contentType.toLowerCase().includes("json")) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
    return { ...entry, body, ...(truncated ? { truncated: true } : {}) };
  });
  return { results, failed, budgetCuts, bodiesCut, deadlineReached };
}

/** Only a complete successful response can become a file. Never echo an upstream error body. */
function projectFile(
  outcome: Extract<Outcome, { bytes: Uint8Array }>,
  sessionId: string,
  resultBytes: number,
): ToolCallOutcome {
  const { bytes, status, truncated } = outcome;
  const mimeType = normalizeMime(outcome.contentType);
  const etag = outcome.headers.etag;
  const entry = {
    index: 0,
    status,
    mime_type: mimeType,
    bytes: bytes.byteLength,
    // Only a strong entity-tag can reproduce this representation with If-Match (RFC 9110).
    ...(etag && /^"[\x21\x23-\x7e\x80-\xff]*"$/.test(etag) ? { etag } : {}),
    ...(outcome.credential ? { credential: credentialMember(outcome.credential) } : {}),
  };
  const report = (error?: string) =>
    jsonResult(
      {
        session_id: sessionId,
        results: [{ ...entry, ...(error ? { error: { code: error } } : {}) }],
      },
      !!error,
    );
  const refuse = (code: string) => ({ result: report(code), shownCount: 1 });
  if (status < 200 || status >= 300) return refuse("upstream_file_unavailable");
  if (status === 206 || truncated || bytes.byteLength > RESOURCE_BLOB_MAX_BYTES)
    return refuse("incomplete_file");
  if (!bytes.byteLength) return refuse("empty_file");
  const text = isTextShapedContentType(mimeType);
  if (!text && mimeType !== "application/pdf" && !isRasterImageMime(mimeType))
    return refuse("unsupported_file_type");

  let decodedText: string | undefined;
  if (text) {
    // The declared charset decodes the body (UTF-8 when none): an unknown label, or bytes it cannot
    // decode, are refused rather than corrupted.
    const charset = /;\s*charset\s*=\s*"?([^";\s]+)/i.exec(outcome.contentType)?.[1] ?? "utf-8";
    try {
      // Any WHATWG label: the constructor throws on one it does not know, caught below.
      const label = charset as ConstructorParameters<typeof TextDecoder>[0];
      decodedText = new TextDecoder(label, { fatal: true }).decode(bytes);
    } catch {
      return refuse("unsupported_file_type");
    }
  }
  // JSON escaping can cost six bytes per text byte; bound the serialized MCP result too.
  const decoded = decodedText === undefined ? undefined : jsonTextHead(decodedText, resultBytes);
  if (decoded?.cut) return refuse("incomplete_file");
  const result = report();
  result.content.push({
    type: "resource",
    resource: {
      uri: `urn:uuid:${crypto.randomUUID()}`,
      mimeType,
      ...(decoded ? { text: decoded.text } : { blob: Buffer.from(bytes).toString("base64") }),
    },
  });
  return { result, shownCount: 1 };
}

export const API_CALL_DESCRIPTION =
  "Calls the integration's API with a connection's credential injected by the platform, never " +
  `shown to you: one request or a batch of up to ${MAX_REQUESTS}.`;

/** What `describe` says of a `{ns}__api_call` beside its `input_schema`. */
export const API_CALL_USAGE =
  "Requests run concurrently, not in order, and each counts against the proxy's rate limit. " +
  "Returns `{ session_id, results }`, one entry per request, in order. An entry with `status` " +
  "is the upstream's own answer, whatever the status (a 401 there is the upstream refusing the " +
  "connection), with `headers` and a text `body`, cut at `max_response_bytes` " +
  "(`truncated: true`); a non-text body is replaced by its size. A 401 entry with `credential` " +
  "`{ status, cause, detail }` is one the platform failed to recover by refreshing the " +
  "credential: `in_use` (the credential stays in use; the 401 may be a permission refusal or " +
  "transient, and `failures`/`max_failures` count toward flagging the connection) or " +
  "`needs_reconnection` (its owner must reconnect it; calls through it are refused until " +
  "then); without it, the upstream refused the request itself. A 3xx whose `Location` is " +
  "outside the connection's `authorized_uris` comes back as is, unfollowed (unless the request " +
  "fills in a credential `{{field}}`): fetch that `Location` yourself right away, since such " +
  "signed URLs expire fast (1 minute for GitHub Actions logs). An entry with `error` " +
  "`{ status, code, detail }` is the platform's refusal and does not stop the other requests: " +
  "`call_permission_required`, `credential_not_found`, `must_choose_connection` (retry with one " +
  "`errors[0].candidate_connections[].id` as `connection_id`), " +
  "`connection_not_in_org_default`, `pinned_connection_unavailable`, `needs_reconnection`, " +
  "`unauthorized_target`, `rate_limited`. A batch has " +
  `${BATCH_DEADLINE_MS / 1000} s: past it, an entry's \`error\` is \`not_sent\` (repeat it) or ` +
  "`no_answer_before_deadline` (sent, and may have run: check before repeating a write). A " +
  "`detail` naming `X-Connection-Id` means " +
  "`connection_id`. A `note` says what was cut and what to do about it. The result is an error " +
  "only when no request got a successful answer. Pass " +
  "its `session_id` to a later call to keep the upstream's cookies. For one file, send one GET " +
  "with `read_as_file: true`. A complete supported response is embedded once as a resource; " +
  "the result includes a strong ETag when available for a later conditional GET using If-Match.";

/** An `api_call` tool's arguments for a caller of `bounds`: parsed, and as JSON Schema. */
interface ApiCallSchemas {
  schema: z.ZodType<ApiCallArguments>;
  inputSchema: Record<string, unknown>;
}

const apiCallSchemas = new WeakMap<ResultBounds, ApiCallSchemas>();

/** The `api_call` schemas of a caller of `bounds`, built once per kind of caller. */
export function apiCallSchemasFor(bounds: ResultBounds): ApiCallSchemas {
  let built = apiCallSchemas.get(bounds);
  if (!built) {
    const schema = buildApiCallSchema(bounds);
    built = { schema, inputSchema: z.toJSONSchema(schema, { target: "draft-7" }) };
    apiCallSchemas.set(bounds, built);
  }
  return built;
}

/**
 * Sends the requests of a `{ns}__api_call` through the proxy. The proxy chooses among every
 * connection of the integration, so a tool whose integration also has connections of another
 * auth names one of its own on each request.
 */
export async function executeApiCall(
  ctx: DispatchContext,
  tool: {
    name: string;
    integration_package_id: string;
    connection_ids: readonly string[];
    /** A request names one of `connection_ids`: the integration has connections of another auth. */
    connection_required: boolean;
  },
  args: ApiCallArguments,
  extra: AppstrateRequestExtra,
  /** Applies to each request naming no `connection_id` of its own. */
  defaultConnectionId: string | undefined,
): Promise<ToolCallOutcome | Refusal> {
  const deadlineMs = batchDeadlineMs;
  const { requests } = args;
  // The proxy's cookie-jar session: a fresh one unless the caller continues a previous call's.
  const sessionId = args.session_id ?? crypto.randomUUID();
  if (args.read_as_file && (requests.length !== 1 || requests[0]?.method !== "GET")) {
    return {
      code: "invalid_argument",
      error: "read_as_file requires exactly one GET.",
      arguments: ["arguments.requests"],
    };
  }
  const bounds = resultBounds(ctx);
  // One file is read whole up to what a resource carries; text bodies under the caller's cap.
  const { cap: maxResponseBytes, shared: sharedCap } =
    args.read_as_file && args.max_response_bytes === undefined
      ? { cap: RESOURCE_BLOB_MAX_BYTES, shared: false }
      : bounds.bodyCap(requests.length, args.max_response_bytes);
  const shared = { integrationId: tool.integration_package_id, sessionId, maxResponseBytes };
  const connectionIds = tool.connection_ids;

  const calls: PreparedCall[] = [];
  for (const [index, request] of requests.entries()) {
    // The refusal names the argument the id came from: the request's own, else the tool-level one.
    const requestArgument = `arguments.requests[${index}].connection_id`;
    const argument = request.connection_id === undefined ? "connection_id" : requestArgument;
    const asked = request.connection_id ?? defaultConnectionId;
    // A connection id is a UUID: named in any case, sent as the listing spells it.
    let connectionId = connectionIds.find((id) => id.toLowerCase() === asked?.toLowerCase());
    if (asked !== undefined && connectionId === undefined) {
      return {
        code: "invalid_argument",
        error: `${argument} names none of ${tool.name}'s connections.`,
        arguments: [argument],
        hint: `Pass one of: ${connectionIds.join(", ")}.`,
      };
    }
    if (connectionId === undefined && tool.connection_required) {
      if (connectionIds.length > 1) {
        return {
          code: "missing_argument",
          error: `${requestArgument} is required: ${tool.name} reaches several connections.`,
          arguments: [requestArgument],
          hint: `Pass one of: ${connectionIds.join(", ")}.`,
        };
      }
      connectionId = connectionIds[0];
    }
    const prepared = prepareCall(
      ctx,
      { ...request, ...(connectionId ? { connection_id: connectionId } : {}) },
      index,
      shared,
    );
    if ("code" in prepared) return prepared;
    calls.push(prepared);
  }

  const signal: AbortSignal | undefined = extra.signal;
  // Every body this call may hold is admitted before the first request is sent.
  return bounds.admit(maxResponseBytes * calls.length, signal, async () => {
    const deadline = AbortSignal.timeout(deadlineMs);
    const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const outcomes = await mapWithConcurrency(calls, CONCURRENCY, async (prepared) => {
      // The caller's abort sends nothing more and fails the call; the deadline only stops sending.
      signal?.throwIfAborted();
      if (deadline.aborted) return { deadline: { sent: false } } satisfies Outcome;
      // One request failing below the proxy's own error handling must not lose the others.
      return dispatchCall(ctx, prepared, bounded).catch((err: unknown): Outcome => {
        if (signal?.aborted) throw err;
        if (deadline.aborted) return { deadline: { sent: true } };
        logger.error("mcp: call_integration_tool dispatch failed", {
          error: err instanceof Error ? err.name : typeof err,
        });
        return {
          error: { status: 500, code: "internal_error", detail: "The proxy did not answer." },
        };
      });
    });
    const first = outcomes[0];
    if (args.read_as_file && first && "bytes" in first) {
      return projectFile(first, sessionId, bounds.resultBytes);
    }
    const { results, failed, budgetCuts, bodiesCut, deadlineReached } = projectOutcomes(
      outcomes,
      bounds.resultBytes,
      sharedCap,
    );
    // What was cut, in one sentence each: also under `_meta`, where a reader of a result kept out
    // of the model's context (the chat's link) still finds it.
    const cuts = [
      ...(budgetCuts > 0 ? [budgetCutNote(outcomes.length, bounds.resultBytes)] : []),
      ...(bodiesCut > 0 ? [bodyCutNote(bodiesCut, maxResponseBytes, sharedCap, bounds)] : []),
    ];
    const notes = [
      ...cuts,
      ...(deadlineReached
        ? [
            `The batch reached its ${deadlineMs / 1000} s deadline: the entries answered are ` +
              "kept, `not_sent` ones were never sent, `no_answer_before_deadline` ones may have run.",
          ]
        : []),
    ];
    const result = jsonResult(
      {
        session_id: sessionId,
        results,
        ...(notes.length > 0 ? { note: notes.join(" ") } : {}),
      },
      // An error only when no request got a successful answer.
      failed === results.length,
    );
    if (cuts.length > 0) result._meta = { [RESULT_NOTE_META_KEY]: cuts.join(" ") };
    return { result, shownCount: results.length };
  });
}

/**
 * The note on bodies the result's `resultBytes` budget cut: the one body of a single request, or
 * the later bodies of a batch, whose requests were all sent.
 */
function budgetCutNote(requests: number, resultBytes: number): string {
  if (requests === 1) {
    return (
      `The body was cut at the result's ${resultBytes}-byte budget (\`truncated: true\`): ` +
      "narrow the request (filters, pagination, a smaller range)."
    );
  }
  return (
    `The result's ${resultBytes}-byte body budget ran out, so later bodies are cut; every ` +
    "request answered was sent, so repeat only the reads, in a smaller batch."
  );
}

/**
 * The note on `count` bodies the proxy cut at `cap`: the batch's share of its result, which a read
 * repeated alone escapes, or the cap one body is read under, which only a narrower request does.
 */
function bodyCutNote(count: number, cap: number, shared: boolean, bounds: ResultBounds): string {
  const cut = `${count === 1 ? "A body was" : `${count} bodies were`} cut at ${cap} bytes`;
  if (shared) {
    return (
      `${cut}, this batch's share of its ${bounds.resultBytes}-byte result: repeat a cut read ` +
      "alone to receive more of it."
    );
  }
  return (
    `${cut} (\`truncated: true\`): narrow the request (filters, pagination, a smaller range) ` +
    "rather than repeating it" +
    (cap < bounds.maxBodyBytes
      ? `, or raise \`max_response_bytes\` (at most ${bounds.maxBodyBytes}).`
      : ".")
  );
}
