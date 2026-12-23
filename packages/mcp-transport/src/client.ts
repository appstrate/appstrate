// SPDX-License-Identifier: Apache-2.0

/**
 * MCP client factories, all on the v2 client SDK; how each connects: this package's README.
 *
 * No retry, no reconnection logic and no auth: credentials ride in
 * the injected `fetch` (the credential proxy) or in static headers.
 */

import { boundResourceResponse } from "./resource-response.ts";
import {
  Client as DualEraClient,
  ProtocolError,
  ProtocolErrorCode,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  type CallToolResult,
  type GetPromptResult,
  type Implementation,
  type Progress,
  type Prompt,
  type ReadResourceResult,
  type Root,
  type ServerCapabilities,
  type Transport,
} from "@modelcontextprotocol/client";
import {
  GetPromptResultSchema,
  ListPromptsResultSchema,
  ResultSchema,
} from "@modelcontextprotocol/core";
import { createCache } from "@appstrate/core/cache";
import { findCause } from "@appstrate/core/error-cause";
import type { SkillEntry, SkillResource } from "@appstrate/core/skill-uri";
import { z } from "zod";
import {
  headerParameters,
  readToolListPage,
  type ExcludedTool,
  type ToolListPage,
} from "./tool-list.ts";
import { compileOutputSchema, outputSchemaValidator } from "./output-schema-compiler.ts";
import { sanitiseDetail } from "./sanitize.ts";
import type { AppstrateTool } from "./surface.ts";

/** Total cap on a progress call (its `timeout` is an idle one), far above `ssh_exec`'s 600 s. */
const MCP_PROGRESS_CALL_MAX_TOTAL_MS = 60 * 60_000;

const DEFAULT_CLIENT_INFO: Implementation = {
  name: "appstrate-mcp-client",
  version: "0.0.0",
};

/**
 * Endpoints found legacy: their next connect skips the probe. Keyed by endpoint, not origin: one
 * host can serve both eras on different paths. A legacy verdict cannot expire on its own (an
 * upgraded dual-era server still answers `initialize`), hence the TTL.
 */
const legacyEndpoints = createCache<true>({
  name: "mcp-transport.legacy-endpoints",
  ttlMs: 15 * 60_000,
});

/** The endpoint an era verdict belongs to: origin and path; query and fragment do not pick a server. */
const eraKey = (url: URL) => `${url.origin}${url.pathname}`;

const isRememberedLegacy = (url: URL) => legacyEndpoints.peek(eraKey(url)) === true;

const rememberLegacy = (url: URL) => legacyEndpoints.set(eraKey(url), true);

function forgetLegacy(url: URL): void {
  // `invalidate` broadcasts: not on every modern connect.
  if (isRememberedLegacy(url)) legacyEndpoints.invalidate(eraKey(url));
}

/** Forget every era verdict: each endpoint's next connect probes. For tests (`./testing`). */
export function forgetProtocolEras(): void {
  legacyEndpoints.clear();
}

/**
 * Bound on `server/discover`, which the SDK would otherwise let run its 60 s default. It also
 * bounds a `modern` connect, whose probe is its handshake and carries no signal.
 */
const ERA_PROBE_TIMEOUT_MS = 10_000;

/** The revision a `modern` connect pins. */
export const MODERN_PROTOCOL_VERSION = "2026-07-28";

export interface McpProtocol {
  /** `modern`: 2026-07-28 and later, stateless. `legacy`: the 2025 `initialize` handshake. */
  era: "modern" | "legacy";
  version: string | undefined;
}

export interface AppstrateMcpClientOptions {
  /** How the client names itself: in `_meta` (modern) or in `initialize` (legacy). */
  clientInfo?: Implementation;
  /** Per-call timeout in milliseconds; the SDK aborts the fetch when it fires. */
  defaultTimeoutMs?: number;
}

export interface McpHttpClientOptions extends AppstrateMcpClientOptions {
  /**
   * `auto` (default) negotiates, using the legacy verdicts; `modern` pins 2026-07-28, never
   * falling back to `initialize` nor reading a verdict (README).
   */
  era?: "auto" | "modern";
  bearerToken?: string;
  fetch?: typeof fetch;
  extraHeaders?: Record<string, string>;
  /** Cancels the whole connect, the attempt in flight included ({@link connectWithSignal}). */
  signal?: AbortSignal;
}

/** A progress notification as a call receives it: its `_meta` is handed on with the rest. */
export type ReceivedProgress = Progress & { _meta?: Record<string, unknown> };

/** The surface every consumer reads, whichever SDK line and protocol era is underneath. */
export interface AppstrateMcpClient {
  getServerCapabilities(): ServerCapabilities | undefined;
  /** An anonymous modern server leaves it unset. */
  getServerVersion(): Implementation | undefined;
  getInstructions(): string | undefined;
  getProtocol(): McpProtocol | undefined;
  /**
   * Every `tools/list` page; throws, with no partial list, where {@link walkPages} does, and
   * past {@link MAX_LISTED_TOOLS} tools or {@link MAX_LISTED_TOOLS_BYTES} bytes. From this call
   * on, the session checks each result against the `outputSchema` its tool was listed with.
   */
  listTools(options?: {
    signal?: AbortSignal;
  }): Promise<{ tools: AppstrateTool[]; excluded: ExcludedTool[] }>;
  /** One `tools/list` page: the first without `cursor`, else the page `cursor` names. */
  listToolsPage(options?: { cursor?: string; signal?: AbortSignal }): Promise<ToolListPage>;
  /**
   * On a modern connection, the parameters the tool declares with `x-mcp-header` are mirrored as
   * headers, from the definition this session listed, page by page or whole. `meta` is sent as
   * the request's `_meta`.
   */
  callTool(
    args: { name: string; arguments?: Record<string, unknown> },
    options?: {
      meta?: Record<string, unknown>;
      /** The tool's {@link headerParameters}, for a session that did not list it. */
      headerParameters?: AppstrateTool["inputSchema"];
      signal?: AbortSignal;
      timeoutMs?: number;
      /** Requests progress; `timeoutMs` then restarts on each notification. */
      onProgress?: (progress: ReceivedProgress) => void;
    },
  ): Promise<CallToolResult>;
  readResource(
    args: { uri: string },
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<ReadResourceResult>;
  /**
   * Every `skills/list` page of the Skills extension (SEP-2640), `meta` sent as each request's
   * `_meta` (a provider parameter). Throws, with no partial list, on an answer that is not a list
   * of entries, and where {@link walkPages} does.
   */
  listSkills(options?: {
    meta?: Record<string, unknown>;
    signal?: AbortSignal;
  }): Promise<{ skills: ListedSkillEntry[] }>;
  /**
   * Every `prompts/list` page. Throws, with no partial list, on a malformed page, and where
   * {@link walkPages} does.
   */
  listPrompts(options?: { signal?: AbortSignal }): Promise<{ prompts: Prompt[] }>;
  /** One `prompts/get`: a name the server does not serve is its `-32602` error. */
  getPrompt(
    args: { name: string; arguments?: Record<string, string> },
    options?: { signal?: AbortSignal },
  ): Promise<GetPromptResult>;
  close(): Promise<void>;
}

/**
 * Connect a fresh MCP client to a Streamable HTTP server, in whichever protocol era it speaks
 * (README, "createMcpHttpClient"). The returned client is already connected.
 *
 * Every request goes through `options.fetch` when given, redirects included: the injected fetch
 * owns that discipline, egress guard included. One attempt: a failure is the caller's to retry.
 */
export async function createMcpHttpClient(
  url: string | URL,
  options: McpHttpClientOptions = {},
): Promise<AppstrateMcpClient> {
  const targetUrl = url instanceof URL ? url : new URL(url);
  const headers: Record<string, string> = { ...(options.extraHeaders ?? {}) };
  if (options.bearerToken) {
    headers.Authorization = `Bearer ${options.bearerToken}`;
  }
  return connectOnce(targetUrl, headers, options);
}

/**
 * One connect, era included. A `modern` pin connects in it alone. An endpoint remembered legacy
 * connects with `initialize`; only a 4xx that refuses the request itself (the server stopped
 * speaking it) drops the verdict and probes again. An auth refusal, an outage or a busy
 * 408/429 keeps the verdict and surfaces its own error: none says anything of the era, and a
 * re-probe would only wait it out twice.
 */
async function connectOnce(
  targetUrl: URL,
  headers: Record<string, string>,
  options: McpHttpClientOptions,
): Promise<AppstrateMcpClient> {
  if (options.era === "modern") return connectAttempt(targetUrl, headers, options, "modern");
  if (isRememberedLegacy(targetUrl)) {
    try {
      return await connectAttempt(targetUrl, headers, options, "legacy");
    } catch (err) {
      const status = httpStatusOf(err);
      const refused =
        status !== undefined && status >= 400 && status < 500 && !BUSY_4XX.has(status);
      if (options.signal?.aborted || !refused || isAuthRefusal(err)) throw err;
      forgetLegacy(targetUrl);
    }
  }
  return probeThenFallback(targetUrl, headers, options);
}

/**
 * The SDK's negotiation, then, when the probe said nothing of the era, the legacy handshake once.
 * Its error is surfaced only when it says something the probe did not (an auth refusal, a fault
 * of the injected fetch, a 5xx). A 4xx (a modern-only server refusing `initialize`) says the
 * probe's failure was the real one: a transient 5xx stays transient, for the caller to retry.
 */
async function probeThenFallback(
  targetUrl: URL,
  headers: Record<string, string>,
  options: McpHttpClientOptions,
): Promise<AppstrateMcpClient> {
  try {
    return await connectAttempt(targetUrl, headers, options, "auto");
  } catch (err) {
    if (!(err instanceof ProbeInconclusive) || options.signal?.aborted) throw err;
    try {
      const connected = await connectAttempt(targetUrl, headers, options, "legacy");
      rememberLegacy(targetUrl);
      return connected;
    } catch (fallback) {
      if (options.signal?.aborted) throw fallback;
      const status = httpStatusOf(fallback);
      const telling =
        isAuthRefusal(fallback) ||
        isInjectedFetchFault(fallback) ||
        (status !== undefined && status >= 500);
      throw telling ? fallback : err.cause;
    }
  }
}

/** Errors the injected `fetch` threw: handed back as themselves, never re-read as an era signal. */
const injectedFetchFaults = new WeakSet<object>();
const isInjectedFetchFault = (err: unknown) =>
  typeof err === "object" && err !== null && injectedFetchFaults.has(err);

/** A probe that said nothing of the era (5xx, timeout): carries the SDK's error as `cause`. */
class ProbeInconclusive extends Error {
  constructor(cause: unknown) {
    super(`MCP era probe inconclusive: ${cause instanceof Error ? cause.message : String(cause)}`, {
      cause,
    });
  }
}

function postedMethod(init: RequestInit | undefined): string | undefined {
  if (typeof init?.body !== "string") return undefined;
  try {
    const method = (JSON.parse(init.body) as { method?: unknown }).method;
    return typeof method === "string" ? method : undefined;
  } catch {
    return undefined;
  }
}

async function connectAttempt(
  targetUrl: URL,
  headers: Record<string, string>,
  options: McpHttpClientOptions,
  era: "auto" | "modern" | "legacy",
): Promise<AppstrateMcpClient> {
  // The SDK wraps a fault of the probe's request in an `SdkError`; the fault the injected fetch
  // threw (a credential proxy's refusal) is handed back as itself. The methods sent tell a failed
  // probe from a failed handshake.
  const baseFetch = options.fetch ?? fetch;
  let pastProbe = false;
  const observedFetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const method = postedMethod(init);
    if (method !== undefined && method !== "server/discover") pastProbe = true;
    try {
      const response = await baseFetch(input, init);
      if (method === "resources/read") return boundResourceResponse(response, "request");
      if ((init?.method ?? "GET") === "GET")
        return boundResourceResponse(response, "shared-stream");
      return response;
    } catch (err) {
      if (typeof err === "object" && err !== null) injectedFetchFaults.add(err);
      throw err;
    }
  }) as typeof fetch;
  const transport = new StreamableHTTPClientTransport(targetUrl, {
    requestInit: { headers },
    redirectPolicy: "follow",
    fetch: observedFetch,
  });
  const client = new DualEraClient(options.clientInfo ?? DEFAULT_CLIENT_INFO, {
    jsonSchemaValidator: outputSchemaValidator,
    versionNegotiation: {
      // Pin mode never falls back: a probe that is not modern evidence fails the connect.
      mode: era === "modern" ? { pin: MODERN_PROTOCOL_VERSION } : "auto",
      probe: { timeoutMs: Math.min(ERA_PROBE_TIMEOUT_MS, options.defaultTimeoutMs ?? Infinity) },
    },
  });
  try {
    await connectWithSignal(client, transport, options.signal, era === "legacy");
  } catch (err) {
    await transport.close().catch(() => {});
    if (options.signal?.aborted) throw abortReason(options.signal);
    const cause = err instanceof SdkError ? err.cause : undefined;
    if (isInjectedFetchFault(cause)) throw cause;
    if (era === "auto" && !pastProbe && isInconclusiveProbe(err)) throw new ProbeInconclusive(err);
    throw err;
  }
  // Only a probe sets the verdict: never renewed on the cached path (a busy endpoint would never
  // be re-probed), never set by a caller's pin.
  if (era === "auto") {
    if (client.getProtocolEra() === "legacy") rememberLegacy(targetUrl);
    else forgetLegacy(targetUrl);
  }
  return wrapClient(client, transport, options.defaultTimeoutMs);
}

/** A probe answered 5xx, or not at all in time. */
function isInconclusiveProbe(err: unknown): boolean {
  const status = httpStatusOf(err);
  if (status !== undefined) return status >= 500;
  return isRequestTimeout(err);
}

export function isMcpProtocolError(err: unknown): err is ProtocolError {
  return err instanceof ProtocolError;
}

/** The SDK gave up waiting for an answer: its own timeout, or the request's signal aborting. */
export function isRequestTimeout(err: unknown): boolean {
  return err instanceof SdkError && err.code === SdkErrorCode.RequestTimeout;
}

/** A 401/403: the credential's verdict, which no other era would change. */
function isAuthRefusal(err: unknown): boolean {
  const status = httpStatusOf(err);
  return status === 401 || status === 403 || err instanceof UnauthorizedError;
}

/**
 * The JSON-RPC error a server answered a request with (`{ code, message }` of its error
 * response), or `undefined` for any other failure: a transport fault, an HTTP refusal, a local
 * timeout. The message is the server's own, untrusted text.
 */
export function jsonRpcErrorOf(err: unknown): { code: number; message: string } | undefined {
  if (!(err instanceof ProtocolError)) return undefined;
  return { code: err.code, message: err.message };
}

/**
 * What the server answered when the SDK could not take it as the request's result, as what
 * follows the server's name in a sentence: a malformed result, one of a type this client did not
 * announce, or a request for input it cannot fulfil. One bounded line, what it quotes of the
 * server sanitised.
 */
export function invalidResultOf(err: unknown): string | undefined {
  if (!(err instanceof SdkError)) return undefined;
  switch (err.code) {
    case SdkErrorCode.InvalidResult:
      return `answered a malformed result: ${sanitiseDetail(err.message)}`;
    case SdkErrorCode.UnsupportedResultType: {
      const type = sanitiseDetail(String((err.data as { resultType?: unknown }).resultType));
      return type === "task"
        ? "answered with a task, which this client did not announce it can follow: the server may " +
            "be running it, and its result cannot be read. Calling again could run it twice."
        : `answered with a result of type '${type}', which this client does not support. The same call gets the same answer.`;
    }
    case SdkErrorCode.CapabilityNotSupported:
    case SdkErrorCode.InputRequiredRoundsExceeded:
      return (
        "asked for more input before completing the call, which this client cannot give. " +
        "The same call gets the same answer; arguments that leave nothing to ask may pass."
      );
    default:
      return undefined;
  }
}

/**
 * How a call its `signal` ended reads in a call journal: past its deadline, or `cancelled` by its
 * caller (a client gone, a run over); `undefined` while the signal stands.
 */
export function stoppedOutcome(
  signal: AbortSignal | undefined,
): "upstream_timeout" | "cancelled" | undefined {
  if (!signal?.aborted) return undefined;
  // The reason itself, not its causes: a run ended by some other call's timeout stopped this one.
  const reason = signal.reason as { name?: unknown } | null | undefined;
  return reason?.name === "TimeoutError" ? "upstream_timeout" : "cancelled";
}

/** How a `tools/call` ended, as a call journal records it. */
export type ToolCallEnd =
  /** Answered; `error` when the tool failed: `isError`, a JSON-RPC error, an unusable result. */
  | { error: boolean }
  /** No answer was read: why when the call itself tells, and what ended it. */
  | { error: null; outcome: "upstream_timeout" | "cancelled" | undefined; cause: unknown };

/** The end of `work`, a `tools/call` bound by `signal`; never rejects. */
export async function toolCallEnd(
  work: Promise<CallToolResult>,
  signal: AbortSignal | undefined,
): Promise<ToolCallEnd> {
  try {
    return { error: (await work).isError === true };
  } catch (err) {
    if (isMcpProtocolError(err) || invalidResultOf(err) !== undefined) return { error: true };
    const stopped = stoppedOutcome(signal);
    if (stopped) return { error: null, outcome: stopped, cause: signal!.reason };
    const timedOut = isRequestTimeout(err) || findCause(err, (e) => e.name === "TimeoutError");
    return { error: null, outcome: timedOut ? "upstream_timeout" : undefined, cause: err };
  }
}

/** The HTTP status a refused connect or call carries, from the SDK's data or its message. */
export function httpStatusOf(err: unknown): number | undefined {
  if (err instanceof SdkHttpError) return err.status;
  // The server answered the request: a status its text quotes is not the exchange's.
  if (isMcpProtocolError(err) || invalidResultOf(err) !== undefined) return undefined;
  const msg = err instanceof Error ? err.message : String(err);
  const match = /\b(?:HTTP|status(?: code)?)[:\s]*(\d{3})\b/i.exec(msg);
  return match ? Number(match[1]) : undefined;
}

/**
 * `client.connect` with the caller's signal attached: the only bound on a wedged handshake. The `initialize` request takes the signal;
 * the SDK builds the `server/discover` probe without it, so an abort also closes the transport.
 * An abort the SDK did not act on still fails the connect once it returns.
 *
 * RESIDUAL, on purpose: after `initialize` the SDK awaits `notifications/initialized` without a
 * signal, so an abort landing then fails the connect only once that one POST returns.
 * `client-connect-residual` in the tests pins it.
 */
async function connectWithSignal(
  client: DualEraClient,
  transport: StreamableHTTPClientTransport,
  signal: AbortSignal | undefined,
  knownLegacy: boolean,
): Promise<void> {
  signal?.throwIfAborted();
  const onAbort = () => void transport.close().catch(() => {});
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    await client.connect(transport, {
      ...(signal ? { signal } : {}),
      ...(knownLegacy ? { prior: { kind: "legacy" } } : {}),
    });
    signal?.throwIfAborted();
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("MCP connect aborted", "AbortError");
}

/** The 4xx a server answers when it is busy, not refusing: no sign of its era. */
const BUSY_4XX = new Set([408, 429]);

interface SessionRequestOptions {
  signal?: AbortSignal;
  timeout?: number;
  onprogress?: (progress: ReceivedProgress) => void;
  resetTimeoutOnProgress?: boolean;
}

/**
 * Tools one listing may hold, excluded entries included. The platform keeps at most 500 per
 * integration in its reports (`OBSERVED_TOOLS_MAX_COUNT`); the largest public MCP servers list a
 * few hundred. A server past this is refused rather than held in memory and judged tool by tool.
 */
const MAX_LISTED_TOOLS = 1_000;

/**
 * UTF-8 bytes of the descriptors one listing may hold, as JSON. A descriptor kept is at most a
 * 2 KiB description and 8 KiB of schemas (`sanitize.ts`): 1 000 of them average under 8 KiB in
 * practice, and without this bound 64 pages of 1 MiB (a stdio line's cap) would be 64 MiB.
 */
const MAX_LISTED_TOOLS_BYTES = 8 * 1024 * 1024;

/**
 * A `skills/list` entry as any SEP-2640 server may send it: `resources` lists every file, or is
 * `"dynamic"` when the server does not enumerate them.
 */
export type ListedSkillEntry = Omit<SkillEntry, "resources"> & {
  resources: SkillResource[] | "dynamic";
};

/** Ceiling on the pages of one paginated list. */
const MAX_LIST_PAGES = 64;

/**
 * The pages of a paginated list, up to one that names no next page. MCP has a client read nothing in
 * a cursor but its presence, and some servers write an empty one on their last page: a page that
 * holds entries and brings no new name ends the list too, left out, as does an empty page naming
 * the cursor it was read with, or the refusal of an empty cursor as invalid params. Throws past
 * {@link MAX_LIST_PAGES} pages.
 */
export async function* walkPages<P extends { nextCursor?: string | undefined }>(
  method: string,
  read: (cursor: string | undefined) => Promise<P>,
  namesOf: (page: P) => string[],
): AsyncGenerator<P, void> {
  const known = new Set<string>();
  let cursor: string | undefined;
  for (let n = 0; n < MAX_LIST_PAGES; n++) {
    let page: P;
    try {
      page = await read(cursor);
    } catch (err) {
      if (cursor === "" && jsonRpcErrorOf(err)?.code === ProtocolErrorCode.InvalidParams) return;
      throw err;
    }
    const names = namesOf(page);
    if (names.length > 0 && names.every((name) => known.has(name))) return;
    yield page;
    const next = page.nextCursor;
    if (next === undefined || (names.length === 0 && next === cursor)) return;
    cursor = next;
    for (const name of names) known.add(name);
  }
  throw new Error(`${method} did not end within ${MAX_LIST_PAGES} pages`);
}

function isSkillEntry(value: unknown): value is ListedSkillEntry {
  const entry = value as Partial<ListedSkillEntry> | null;
  const frontmatter = entry?.frontmatter as Partial<SkillEntry["frontmatter"]> | undefined;
  return (
    typeof entry?.uri === "string" &&
    typeof frontmatter?.name === "string" &&
    typeof frontmatter.description === "string" &&
    (entry.resources === "dynamic" ||
      (Array.isArray(entry.resources) &&
        entry.resources.every(
          (resource: Partial<SkillResource> | null) =>
            typeof resource?.uri === "string" &&
            typeof resource.digest === "string" &&
            Number.isSafeInteger(resource.size) &&
            (resource.size as number) >= 0,
        )))
  );
}

/** One `skills/list` page; any malformed entry fails the whole list. */
function readSkillPage(raw: unknown): { items: ListedSkillEntry[]; nextCursor?: string } {
  const page = raw as { skills?: unknown; nextCursor?: unknown } | null;
  const skills = page?.skills;
  if (!Array.isArray(skills)) throw new Error("skills/list answered without a `skills` array");
  const malformed = skills.findIndex((entry) => !isSkillEntry(entry));
  if (malformed !== -1) throw new Error(`skills/list entry ${malformed} is not a skill entry`);
  if (page?.nextCursor !== undefined && typeof page.nextCursor !== "string") {
    throw new Error("skills/list answered a `nextCursor` that is not a string");
  }
  return { items: skills as ListedSkillEntry[], nextCursor: page?.nextCursor };
}

/** One `prompts/list` page. */
function readPromptPage(raw: unknown): { items: Prompt[]; nextCursor?: string } {
  const page = ListPromptsResultSchema.safeParse(raw);
  if (!page.success) throw new Error("prompts/list answered a page that is not a prompt list");
  return { items: page.data.prompts, nextCursor: page.data.nextCursor };
}

const ToolListPageSchema = z.looseObject({ tools: z.array(z.unknown()) });

/** MCP 2026-07-28 `HeaderMismatch`. */
const HEADER_MISMATCH = -32020;

export interface McpTransportClientOptions extends AppstrateMcpClientOptions {
  /** Cancels the connect. A failed connect closes the transport. */
  signal?: AbortSignal;
  /** The `roots/list` answer, advertised with `listChanged: false`. */
  roots?: Root[];
}

/** Connect over a non-HTTP transport (stdio) on the SDK's default `initialize` handshake. */
export async function connectMcpClient(
  transport: Transport,
  options: McpTransportClientOptions = {},
): Promise<AppstrateMcpClient> {
  const { roots } = options;
  const client = new DualEraClient(options.clientInfo ?? DEFAULT_CLIENT_INFO, {
    jsonSchemaValidator: outputSchemaValidator,
    ...(roots ? { capabilities: { roots: { listChanged: false } } } : {}),
  });
  if (roots) client.setRequestHandler("roots/list", () => ({ roots }));
  try {
    await client.connect(transport, options.signal ? { signal: options.signal } : undefined);
  } catch (err) {
    await transport.close().catch(() => {});
    throw err;
  }
  return wrapClient(client, transport, options.defaultTimeoutMs);
}

/** The client surface over a connected v2 SDK `Client` (README, "Tools"). */
export function wrapClient(
  client: DualEraClient,
  transport: { close(): Promise<void> },
  defaultTimeoutMs?: number,
  maxTotalMs: number = MCP_PROGRESS_CALL_MAX_TOTAL_MS,
): AppstrateMcpClient {
  let closed = false;
  let listed = new Map<string, Pick<AppstrateTool, "name" | "inputSchema" | "outputSchema">>();
  /** Set by `listTools()`; without it, a call needs its tool's mirrored parameters alone. */
  let checksOutputs = false;
  const learned = (tool: AppstrateTool) =>
    checksOutputs ? tool : { name: tool.name, inputSchema: headerParameters(tool.inputSchema) };
  const signalOption = (signal: AbortSignal | undefined) => (signal ? { signal } : {});
  const requestOptions = (signal: AbortSignal | undefined) => ({
    ...signalOption(signal),
    ...(defaultTimeoutMs ? { timeout: defaultTimeoutMs } : {}),
  });
  // On 2026-07-28 the SDK checks the wire shape first: a malformed entry costs the whole page.
  const listToolsPage = async (
    cursor: string | undefined,
    options: SessionRequestOptions,
  ): Promise<ToolListPage> =>
    readToolListPage(
      await client.request(
        { method: "tools/list", params: cursor === undefined ? {} : { cursor } },
        ToolListPageSchema,
        options,
      ),
    );
  /** A walk that fails leaves the definitions as they were; a call made mid-walk sees them. */
  const walkTools = async (options: SessionRequestOptions) => {
    const tools: AppstrateTool[] = [];
    const excluded: ExcludedTool[] = [];
    let bytes = 0;
    const pages = walkPages(
      "tools/list",
      (cursor) => listToolsPage(cursor, options),
      (page) => [...page.tools, ...page.excluded].map(({ name }) => name),
    );
    for await (const page of pages) {
      excluded.push(...page.excluded);
      for (const tool of page.tools) {
        // The SDK refuses every call of a tool whose results it cannot validate.
        const output = checksOutputs && tool.outputSchema && compileOutputSchema(tool.outputSchema);
        if (!output || output.ok) tools.push(tool);
        else {
          const reason = sanitiseDetail(`outputSchema does not compile: ${output.error}`);
          excluded.push({ name: tool.name, reason });
        }
      }
      if (tools.length + excluded.length > MAX_LISTED_TOOLS) {
        throw new Error(`tools/list holds more than ${MAX_LISTED_TOOLS} tools`);
      }
      bytes += new TextEncoder().encode(JSON.stringify(page.tools)).length;
      if (bytes > MAX_LISTED_TOOLS_BYTES) {
        throw new Error(
          `tools/list holds more than ${MAX_LISTED_TOOLS_BYTES} bytes of descriptors`,
        );
      }
    }
    listed = new Map(tools.map((tool) => [tool.name, learned(tool)]));
    return { tools, excluded };
  };
  const callTool = async (
    args: { name: string; arguments?: Record<string, unknown>; _meta?: Record<string, unknown> },
    options: SessionRequestOptions,
    given: AppstrateTool["inputSchema"] = { type: "object" },
  ): Promise<CallToolResult> => {
    const send = () =>
      client.callTool(args, {
        ...options,
        // Always given: without one, the SDK recovers from a `HeaderMismatch` by itself, over an
        // unbounded listing. It types schemas as JSON values; this is the listed wire object.
        toolDefinition: (listed.get(args.name) ?? {
          name: args.name,
          inputSchema: given,
        }) as never,
      }) as Promise<CallToolResult>;
    try {
      return await send();
    } catch (err) {
      // On a modern connection `HeaderMismatch` (SEP-2243) refuses the call before the tool runs:
      // the definition is missing or stale, so the tools are listed and the call resent once. On
      // a legacy one -32020 may follow a run call.
      if (
        client.getProtocolEra() !== "modern" ||
        (err as { code?: unknown } | null)?.code !== HEADER_MISMATCH
      ) {
        throw err;
      }
      try {
        await walkTools({
          ...signalOption(options.signal),
          ...(options.timeout ? { timeout: options.timeout } : {}),
        });
      } catch {
        throw err;
      }
      if (!listed.has(args.name)) throw err;
      return await send();
    }
  };
  /** Every item of a list paginated by {@link walkPages}. */
  const listAll = async <T>(
    method: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    readPage: (raw: unknown) => { items: T[]; nextCursor?: string | undefined },
    nameOf: (item: T) => string,
  ): Promise<T[]> => {
    const items: T[] = [];
    const pages = walkPages(
      method,
      async (cursor) =>
        readPage(
          await request(
            method,
            { ...(cursor === undefined ? {} : { cursor }), ...params },
            requestOptions(signal),
          ),
        ),
      (page) => page.items.map(nameOf),
    );
    for await (const page of pages) items.push(...page.items);
    return items;
  };
  // The SDK sends a method outside the spec only with a result schema.
  const request = (
    method: string,
    params: Record<string, unknown>,
    options: SessionRequestOptions,
  ) => client.request({ method, params }, ResultSchema, options);
  // The SDK answers a closed client's `tools/list` with `[]`, not a failure.
  const live = () => {
    if (closed) throw new Error("MCP client is closed");
  };
  return {
    getServerCapabilities: () => client.getServerCapabilities() as ServerCapabilities | undefined,
    getServerVersion: () => client.getServerVersion() as Implementation | undefined,
    getInstructions: () => client.getInstructions(),
    getProtocol() {
      const era = client.getProtocolEra();
      return era ? { era, version: client.getNegotiatedProtocolVersion() } : undefined;
    },
    async listTools(options) {
      live();
      checksOutputs = true;
      return walkTools(signalOption(options?.signal));
    },
    async listToolsPage(options) {
      live();
      const page = await listToolsPage(options?.cursor, signalOption(options?.signal));
      for (const tool of page.tools) listed.set(tool.name, learned(tool));
      return page;
    },
    async callTool({ name, arguments: input }, options) {
      live();
      const args = { name, arguments: input, ...(options?.meta ? { _meta: options.meta } : {}) };
      const timeout = options?.timeoutMs ?? defaultTimeoutMs;
      const timeoutOption = timeout ? { timeout } : {};
      if (!options?.onProgress) {
        return callTool(
          args,
          { ...signalOption(options?.signal), ...timeoutOption },
          options?.headerParameters,
        );
      }
      // With progress, `timeout` is an idle timeout: the total is capped by `maxTotalMs`
      // through the signal, so the SDK's cancel path tells the server (a
      // `notifications/cancelled`, or on a modern connection the closed response stream).
      const total = new AbortController();
      const timer = setTimeout(
        () =>
          total.abort(
            new SdkError(SdkErrorCode.RequestTimeout, "Maximum total timeout exceeded", {
              maxTotalTimeout: maxTotalMs,
            }),
          ),
        maxTotalMs,
      );
      (timer as { unref?: () => void }).unref?.();
      const signal = options.signal
        ? AbortSignal.any([options.signal, total.signal])
        : total.signal;
      try {
        return await callTool(
          args,
          {
            onprogress: options.onProgress,
            resetTimeoutOnProgress: true,
            signal,
            ...timeoutOption,
          },
          options.headerParameters,
        );
      } finally {
        clearTimeout(timer);
      }
    },
    async readResource(args, options) {
      live();
      const timeout = options?.timeoutMs ?? defaultTimeoutMs;
      // The SDK cache bounds entry count, not bytes. Retaining resource bodies across calls
      // would bypass the read budget even when only one upstream request is active.
      return (await client.readResource(args, {
        ...signalOption(options?.signal),
        ...(timeout ? { timeout } : {}),
        cacheMode: "bypass",
      })) as ReadResourceResult;
    },
    async listSkills(options) {
      live();
      const skills = await listAll<ListedSkillEntry>(
        "skills/list",
        options?.meta ? { _meta: options.meta } : {},
        options?.signal,
        readSkillPage,
        (skill) => skill.uri,
      );
      return { skills };
    },
    async listPrompts(options) {
      live();
      return {
        prompts: await listAll<Prompt>(
          "prompts/list",
          {},
          options?.signal,
          readPromptPage,
          (prompt) => prompt.name,
        ),
      };
    },
    async getPrompt(args, options) {
      live();
      const raw = await request("prompts/get", args, requestOptions(options?.signal));
      const result = GetPromptResultSchema.safeParse(raw);
      if (!result.success) throw new Error("prompts/get answered a result that is not a prompt");
      return result.data;
    },
    async close() {
      if (closed) return;
      closed = true;
      await client.close().catch(() => {});
      await transport.close().catch(() => {});
    },
  };
}
