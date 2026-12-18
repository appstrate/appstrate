// SPDX-License-Identifier: Apache-2.0

/**
 * MCP client factories, all on the v2 client SDK: `createMcpHttpClient` (Streamable HTTP, era
 * negotiated: this package's README), `createMcpSseClient`, `connectMcpClient` (any other
 * transport) and `wrapClient` (an SDK `Client` already connected).
 *
 * No reconnection logic (the caller decides whether to retry) and no auth: credentials ride in
 * the injected `fetch` (the credential proxy) or in static headers.
 */

import { boundResourceResponse } from "./resource-response.ts";
import { mcpFetch } from "./mcp-fetch.ts";
import {
  Client as DualEraClient,
  ProtocolError,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  SSEClientTransport,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  type Root,
  type Transport,
} from "@modelcontextprotocol/client";
import { createCache } from "@appstrate/core/cache";
import type { SkillEntry, SkillResource } from "@appstrate/core/skill-uri";
import { z } from "zod";
import { readToolListPage, type ExcludedTool, type ToolListPage } from "./tool-list.ts";
import type { AppstrateTool } from "./surface.ts";
import {
  GetPromptResultSchema,
  ListPromptsResultSchema,
  ResultSchema,
  type CallToolResult,
  type GetPromptResult,
  type Implementation,
  type Progress,
  type Prompt,
  type ReadResourceResult,
  type ServerCapabilities,
} from "@modelcontextprotocol/sdk/types.js";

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
   * `auto` (default): negotiate the era. `modern`: `server/discover` at 2026-07-28 and nothing
   * else, for a first-party server modern by construction (the platform's own `/api/mcp`, the
   * sidecar's `/mcp`): a failed probe fails the connect with its own error, never falls back to
   * `initialize`. `legacy`: the `initialize` handshake, no probe, for a first-party server legacy
   * by construction (the platform's run-tools server). Only `auto` reads or writes the remembered
   * legacy verdicts.
   */
  era?: "auto" | "modern" | "legacy";
  bearerToken?: string;
  fetch?: typeof fetch;
  extraHeaders?: Record<string, string>;
  /** Opt-in retry of the connect. Single-shot when omitted. */
  retry?: McpConnectRetryOptions;
  /** Cancels the whole connect, the attempt in flight included ({@link connectWithSignal}). */
  signal?: AbortSignal;
}

export interface McpConnectRetryOptions {
  /** Budget of the whole connect, retries included. 60s: a cold pull and boot take 20–45s. */
  deadlineMs?: number;
  /** Attempt `n` sleeps `random(0, min(capMs, baseMs * 2^n))` (full jitter). Default 50ms. */
  baseMs?: number;
  /** Default 1000ms. */
  capMs?: number;
  onRetry?: (info: McpRetryAttemptInfo) => void;
}

export interface McpRetryAttemptInfo {
  url: string;
  /** 0-indexed attempt that just failed. */
  attempt: number;
  delayMs: number;
  errorCode: string | undefined;
  error: unknown;
}

/** The surface every consumer reads, whichever SDK line and protocol era is underneath. */
export interface AppstrateMcpClient {
  getServerCapabilities(): ServerCapabilities | undefined;
  /** An anonymous modern server leaves it unset. */
  getServerVersion(): Implementation | undefined;
  getInstructions(): string | undefined;
  getProtocol(): McpProtocol | undefined;
  /** Every `tools/list` page; throws on a repeated cursor or past {@link MAX_TOOL_PAGES}. */
  listTools(options?: {
    signal?: AbortSignal;
  }): Promise<{ tools: AppstrateTool[]; excluded: ExcludedTool[] }>;
  /**
   * One `tools/list` page: the first without `cursor`, else the page `cursor` names. Read only:
   * calls keep validating against the definitions of the last complete {@link listTools}.
   */
  listToolsPage(options?: { cursor?: string; signal?: AbortSignal }): Promise<ToolListPage>;
  /**
   * The output is validated against the tool's definition from this session's last listing; a
   * modern call made before any listing is validated and mirrored only through the SDK's own
   * recovery. A listed tool whose `outputSchema` cannot compile is refused before the call.
   */
  callTool(
    args: { name: string; arguments?: Record<string, unknown> },
    options?: {
      signal?: AbortSignal;
      timeoutMs?: number;
      /** Requests progress; `timeoutMs` then restarts on each notification. */
      onProgress?: (progress: Progress) => void;
    },
  ): Promise<CallToolResult>;
  readResource(
    args: { uri: string },
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<ReadResourceResult>;
  /**
   * Every `skills/list` page of the Skills extension (SEP-2640), `meta` sent as each request's
   * `_meta` (a provider parameter). Throws, with no partial list, on an answer that is not a list
   * of entries, a server repeating its cursor, or one still paginating past {@link MAX_LIST_PAGES}.
   */
  listSkills(options?: {
    meta?: Record<string, unknown>;
    signal?: AbortSignal;
  }): Promise<{ skills: ListedSkillEntry[] }>;
  /**
   * Every `prompts/list` page. Throws, with no partial list, on a malformed page, a server
   * repeating its cursor, or one still paginating past {@link MAX_LIST_PAGES}.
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
 * owns that discipline, egress guard included. A 401 is a fatal config error, never retried.
 * With `options.retry`, connection-level failures (refused, reset, DNS, timeouts, 5xx, 408, 429)
 * are retried with full-jitter backoff inside the deadline; any other 4xx fails at once.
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
  if (!options.retry) return connectOnce(targetUrl, headers, options);
  return await connectWithRetry(targetUrl, headers, options, options.retry);
}

/**
 * One connect, era included. A pinned era connects in it alone. An endpoint remembered legacy
 * connects with `initialize`; only a 4xx that refuses the request itself (the server stopped
 * speaking it) drops the verdict and probes again. An auth refusal, an outage or a retryable
 * 408/429 keeps the verdict and surfaces its own error: none says anything of the era, and a
 * re-probe would only wait it out twice.
 */
async function connectOnce(
  targetUrl: URL,
  headers: Record<string, string>,
  options: McpHttpClientOptions,
): Promise<AppstrateMcpClient> {
  if (options.era === "legacy" || options.era === "modern") {
    return connectAttempt(targetUrl, headers, options, options.era);
  }
  if (isRememberedLegacy(targetUrl)) {
    try {
      return await connectAttempt(targetUrl, headers, options, "legacy");
    } catch (err) {
      const status = httpStatusOf(err);
      const refused =
        status !== undefined && status >= 400 && status < 500 && !RETRYABLE_4XX.has(status);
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
 * probe's failure was the real one: a transient 5xx stays transient, for a retry loop to ride.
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

/** A server-authored JSON-RPC failure. */
export function isMcpProtocolError(err: unknown): err is ProtocolError {
  return err instanceof ProtocolError;
}

/** The SDK gave up waiting for an answer: its own timeout, or the request's signal aborting. */
export function isRequestTimeout(err: unknown): boolean {
  return (
    (err instanceof SdkError && err.code === SdkErrorCode.RequestTimeout) ||
    err instanceof McpConnectDeadlineError
  );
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

/** The HTTP status a refused connect or call carries, from the SDK's data or its message. */
export function httpStatusOf(err: unknown): number | undefined {
  if (err instanceof SdkHttpError) return err.status;
  const msg = err instanceof Error ? err.message : String(err);
  const match = /\b(?:HTTP|status(?: code)?)[:\s]*(\d{3})\b/i.exec(msg);
  return match ? Number(match[1]) : undefined;
}

/**
 * `client.connect` with the caller's signal attached: the only bound on a wedged handshake, which
 * a retry loop (wrapping attempts) cannot interrupt. The `initialize` request takes the signal;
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

/** No minimum delay: the sidecar boot race is absorbed without taxing every healthy run. */
async function connectWithRetry(
  targetUrl: URL,
  headers: Record<string, string>,
  options: McpHttpClientOptions,
  retry: McpConnectRetryOptions,
): Promise<AppstrateMcpClient> {
  const deadlineMs = retry.deadlineMs ?? 60_000;
  const baseMs = retry.baseMs ?? 50;
  const capMs = retry.capMs ?? 1_000;
  const deadlineAt = Date.now() + deadlineMs;
  const externalSignal = options.signal;
  // The deadline bounds the attempt in flight too, not only the sleeps between attempts.
  const budget = AbortSignal.timeout(deadlineMs);
  const attemptSignal = externalSignal ? AbortSignal.any([externalSignal, budget]) : budget;

  let attempt = 0;
  let lastError: unknown;
  let lastErrorCode: string | undefined;

  while (true) {
    if (externalSignal?.aborted) {
      throw new DOMException("MCP connect aborted by caller signal", "AbortError");
    }
    try {
      return await connectOnce(targetUrl, headers, { ...options, signal: attemptSignal });
    } catch (err) {
      if (!externalSignal?.aborted && (budget.aborted || Date.now() >= deadlineAt)) {
        // An attempt the budget cut says only that it was cut: the attempt before it says why.
        const last = budget.aborted && lastError !== undefined ? lastError : err;
        throw buildDeadlineExceededError(deadlineMs, last, extractErrorCode(last));
      }
      lastError = err;
      lastErrorCode = extractErrorCode(err);
      if (isFatalConnectError(err)) throw err;

      const now = Date.now();
      if (now >= deadlineAt) {
        throw buildDeadlineExceededError(deadlineMs, lastError, lastErrorCode);
      }
      // Clamped to the remaining deadline: the final attempt fires at, not after, its edge.
      const expCap = Math.min(capMs, baseMs * Math.pow(2, attempt));
      const delayMs = Math.min(Math.floor(Math.random() * expCap), deadlineAt - now);
      retry.onRetry?.({
        url: targetUrl.toString(),
        attempt,
        delayMs,
        errorCode: lastErrorCode,
        error: err,
      });
      await sleep(delayMs, externalSignal, deadlineAt);
      attempt += 1;
    }
  }
}

async function sleep(
  ms: number,
  signal: AbortSignal | undefined,
  deadlineAt: number,
): Promise<void> {
  const effective = Math.max(0, Math.min(ms, Math.max(0, deadlineAt - Date.now())));
  if (effective === 0) return;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, effective);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("MCP connect aborted by caller signal", "AbortError"));
    };
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        reject(new DOMException("MCP connect aborted by caller signal", "AbortError"));
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

/** The first Node-style code in the chain (`cause`, `AggregateError.errors`), breadth-first. */
function extractErrorCode(err: unknown): string | undefined {
  const seen = new Set<unknown>();
  const queue: unknown[] = [err];
  let visited = 0;
  while (queue.length > 0 && visited < 16) {
    const cur = queue.shift();
    visited += 1;
    if (cur == null || typeof cur !== "object" || seen.has(cur)) continue;
    seen.add(cur);
    // An SDK error's own `code` (`ERA_NEGOTIATION_FAILED`, …) never names the socket fault.
    const c = (cur as { code?: unknown }).code;
    if (typeof c === "string" && !(cur instanceof SdkError)) return c;
    const errs = (cur as { errors?: unknown }).errors;
    if (Array.isArray(errs)) {
      for (const child of errs) queue.push(child);
    }
    queue.push((cur as { cause?: unknown }).cause);
  }
  return undefined;
}

/**
 * Connection-level codes that warrant a retry, in both namings: Node/undici's and Bun fetch's
 * PascalCase. Without the Bun ones a refused connect to a still-booting sidecar would be fatal.
 */
const RETRYABLE_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "ETIMEDOUT",
  "ECONNRESET",
  "EAI_AGAIN",
  "EPIPE",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "ConnectionRefused",
  "ConnectionReset",
  "ConnectionClosed",
  "ConnectionTimeout",
  "DNSNotFound",
  "DNSTimeout",
]);

/** The 4xx a server answers when it is busy, not refusing: retried, and no sign of its era. */
const RETRYABLE_4XX = new Set([408, 429]);

/** Whether a connect error is permanent (no retry); an unknown shape is, rather than spin. */
function isFatalConnectError(err: unknown): boolean {
  if (err instanceof DOMException && err.name === "AbortError") return true;
  // The code first: fetch wraps socket errors as `TypeError("fetch failed")`.
  const code = extractErrorCode(err);
  if (code && RETRYABLE_CODES.has(code)) return false;
  if (err instanceof TypeError) return true;

  const status = httpStatusOf(err);
  if (status !== undefined) {
    if (RETRYABLE_4XX.has(status)) return false;
    if (status >= 400 && status < 500) return true;
    if (status >= 500) return false;
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (/\b(?:Unauthorized|Forbidden|401|403)\b/.test(msg)) return true;
  if (/\b(?:fetch failed|Failed to connect|network|reset|socket hang up)\b/i.test(msg)) {
    return false;
  }
  return true;
}

class McpConnectDeadlineError extends Error {}

function buildDeadlineExceededError(
  deadlineMs: number,
  lastError: unknown,
  lastErrorCode: string | undefined,
): Error {
  const lastMsg = lastError instanceof Error ? lastError.message : String(lastError);
  const codeHint = lastErrorCode ? ` ${lastErrorCode}` : "";
  const err = new McpConnectDeadlineError(
    `MCP connect deadline exceeded after ${deadlineMs}ms (last error:${codeHint} ${lastMsg})`,
  );
  (err as { cause?: unknown }).cause = lastError;
  return err;
}

interface SessionRequestOptions {
  signal?: AbortSignal;
  timeout?: number;
  onprogress?: (progress: Progress) => void;
  resetTimeoutOnProgress?: boolean;
}

const MAX_TOOL_PAGES = 64;

/**
 * A `skills/list` entry as any SEP-2640 server may send it: `resources` lists every file, or is
 * `"dynamic"` when the server does not enumerate them.
 */
export type ListedSkillEntry = Omit<SkillEntry, "resources"> & {
  resources: SkillResource[] | "dynamic";
};

/** Ceiling on the pages of one paginated list (`skills/list`, `prompts/list`). */
const MAX_LIST_PAGES = 64;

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

/** A `tools/list` page whose entries are left to {@link readToolListPage}. */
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
  const client = new DualEraClient(
    options.clientInfo ?? DEFAULT_CLIENT_INFO,
    roots ? { capabilities: { roots: { listChanged: false } } } : undefined,
  );
  if (roots) client.setRequestHandler("roots/list", () => ({ roots }));
  try {
    await client.connect(transport, options.signal ? { signal: options.signal } : undefined);
  } catch (err) {
    await transport.close().catch(() => {});
    throw err;
  }
  return wrapClient(client, transport, options.defaultTimeoutMs);
}

/** Connect on the deprecated HTTP+SSE transport, whose results all share the GET stream. */
export function createMcpSseClient(
  url: string | URL,
  options: McpTransportClientOptions & { fetch: typeof fetch },
): Promise<AppstrateMcpClient> {
  const transport = new SSEClientTransport(url instanceof URL ? url : new URL(url), {
    fetch: mcpFetch(async (input, init) =>
      boundResourceResponse(
        await options.fetch(input, init),
        (init?.method ?? "GET") === "GET" ? "shared-stream" : "request",
      ),
    ),
  });
  return connectMcpClient(transport, options);
}

/**
 * The client surface over a connected v2 SDK `Client`. `tools/list` pages are raw requests read by
 * {@link readToolListPage}; each `callTool` gets the last complete walk's definition, so the SDK
 * validates its output and mirrors `x-mcp-header` parameters.
 */
export function wrapClient(
  client: DualEraClient,
  transport: { close(): Promise<void> },
  defaultTimeoutMs?: number,
  maxTotalMs: number = MCP_PROGRESS_CALL_MAX_TOTAL_MS,
): AppstrateMcpClient {
  let closed = false;
  let listed = new Map<string, AppstrateTool>();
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
        { method: "tools/list", params: cursor ? { cursor } : {} },
        ToolListPageSchema,
        options,
      ),
      client.getProtocolEra() === "modern",
    );
  /** A walk that fails leaves the definitions as they were; a call made mid-walk sees them. */
  const walkTools = async (options: SessionRequestOptions) => {
    const tools: AppstrateTool[] = [];
    const excluded: ExcludedTool[] = [];
    let cursor: string | undefined;
    for (let n = 0; n < MAX_TOOL_PAGES; n++) {
      const page = await listToolsPage(cursor, options);
      tools.push(...page.tools);
      excluded.push(...page.excluded);
      if (page.nextCursor === undefined) {
        listed = new Map(tools.map((tool) => [tool.name, tool]));
        return { tools, excluded };
      }
      if (page.nextCursor === cursor) {
        throw new Error(`tools/list repeated its cursor '${cursor}': the listing would never end`);
      }
      cursor = page.nextCursor;
    }
    throw new Error(`tools/list did not end within ${MAX_TOOL_PAGES} pages`);
  };
  const callTool = async (
    args: { name: string; arguments?: Record<string, unknown> },
    options: SessionRequestOptions,
  ): Promise<CallToolResult> => {
    const send = (definition: AppstrateTool | undefined) =>
      client.callTool(args, {
        ...options,
        // The v2 `Tool` types schemas as JSON values; the definition is the listed wire object.
        ...(definition ? { toolDefinition: definition as never } : {}),
      }) as Promise<CallToolResult>;
    const definition = listed.get(args.name);
    try {
      return await send(definition);
    } catch (err) {
      // On a modern connection mirroring headers (SEP-2243), `HeaderMismatch` is the transport's
      // rejection before the tool runs: the definition is stale, so it is refreshed and the call
      // sent once more with it (never without, which would set the SDK's own resend going).
      // On a legacy one -32020 is the server's own code for a call that may have run.
      if (
        client.getProtocolEra() !== "modern" ||
        !definition ||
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
      const refreshed = listed.get(args.name);
      if (!refreshed) throw err;
      return await send(refreshed);
    }
  };
  /** Every page of a cursor-paginated list; `method` names the list in its errors. */
  const listAll = async <T>(
    method: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    readPage: (raw: unknown) => { items: T[]; nextCursor?: string | undefined },
  ): Promise<T[]> => {
    const items: T[] = [];
    let cursor: string | undefined;
    for (let n = 0; n < MAX_LIST_PAGES; n++) {
      const page = readPage(
        await request(
          method,
          { ...(cursor === undefined ? {} : { cursor }), ...params },
          requestOptions(signal),
        ),
      );
      items.push(...page.items);
      if (page.nextCursor === undefined) return items;
      if (page.nextCursor === cursor) {
        throw new Error(`${method} repeated its cursor '${cursor}': the listing would never end`);
      }
      cursor = page.nextCursor;
    }
    throw new Error(`${method} did not end within ${MAX_LIST_PAGES} pages`);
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
      return walkTools(signalOption(options?.signal));
    },
    async listToolsPage(options) {
      live();
      return listToolsPage(options?.cursor, signalOption(options?.signal));
    },
    async callTool(args, options) {
      live();
      const timeout = options?.timeoutMs ?? defaultTimeoutMs;
      const timeoutOption = timeout ? { timeout } : {};
      if (!options?.onProgress) {
        return callTool(args, { ...signalOption(options?.signal), ...timeoutOption });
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
        return await callTool(args, {
          onprogress: options.onProgress,
          resetTimeoutOnProgress: true,
          signal,
          ...timeoutOption,
        });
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
      );
      return { skills };
    },
    async listPrompts(options) {
      live();
      return {
        prompts: await listAll<Prompt>("prompts/list", {}, options?.signal, readPromptPage),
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
