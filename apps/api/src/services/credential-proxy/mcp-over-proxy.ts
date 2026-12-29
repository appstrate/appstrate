// SPDX-License-Identifier: Apache-2.0

/**
 * One MCP operation of a remote integration's server: over the credential proxy, each exchange
 * one `proxyCall`, so the connection selection, `authorized_uris`, the egress guard and the 401
 * refresh are the proxy's; or, for an unauthenticated integration (AFPS §7.2), with nothing to
 * inject, directly, egress-guarded on every hop. Shared by the typed tools of a remote integration
 * (`remote-tools.ts`) and the editor's server sync (`integration-server-sync.ts`).
 */

import { AsyncLocalStorage } from "node:async_hooks";
import {
  httpStatusOf,
  invalidResultOf,
  isMcpProtocolError,
  isRequestTimeout,
  jsonRpcErrorOf,
  mcpMethodOf,
  ProtocolErrorCode,
  stoppedOutcome,
  toolCallEnd,
  type AppstrateMcpClient,
  type AppstrateTool,
  type CallToolResult,
  walkPages,
} from "@appstrate/mcp-transport";
import { untilAborted } from "@appstrate/runner-pi";
import { getErrorMessage } from "@appstrate/core/errors";
import { partitionScopesByAuthCatalog } from "@appstrate/core/integration";
import { SsrfBlockedError } from "@appstrate/core/ssrf";
import { OBSERVED_TOOLS_MAX_COUNT, observedToolNameSchema } from "@appstrate/core/sidecar-types";
import {
  parseBearerChallenge,
  requiredScopesFromChallenge,
} from "@appstrate/core/www-authenticate";
import { relayableStatus, templateHost } from "@appstrate/afps-runtime/resolvers";
import type { Actor } from "../../lib/actor.ts";
import { credentialMember, type CredentialStatus } from "../../lib/credential-status-header.ts";
import { findCause } from "@appstrate/core/error-cause";
import { isPlainObject } from "@appstrate/core/safe-json";
import { egressFetchImpl, isCleartextToUntrustedHost } from "../../lib/egress-host-guard.ts";
import { ApiError, type ResolutionFieldError } from "../../lib/errors.ts";
import { logger } from "../../lib/logger.ts";
import {
  proxyProblem,
  upstreamFailureDetail,
  upstreamProxyStatus,
  type ProxyProblemCode,
} from "../../lib/proxy-status.ts";
import type { SpaceScope } from "../../lib/scope.ts";
import { trackAudit } from "../audit.ts";
import type { ProxyReach } from "../integration-connections.ts";
import type { ResolvedIntegrationVersion } from "../integration-service.ts";
import { getCredentialProxyLimits } from "../proxy-limits.ts";
import {
  recordConnectionCalls,
  warnRunCallsNotJournaled,
  type ConnectionCall,
  type JournaledMcpMessage,
} from "./call-journal.ts";
import { bodyReadError, proxyCall, ProxyCallError } from "./core.ts";
import type { ProxyRunSelection } from "./integration-resolver.ts";
import { inProcessOwnOrgMcpFetch } from "./own-mcp-endpoint.ts";

interface McpOperationInput {
  scope: SpaceScope;
  /** `null` only for a run with no actor left: its exchanges are not journaled. */
  actor: Actor | null;
  integrationId: string;
  /** Who issued the exchanges: a platform request's caller, or a run's (no request). */
  caller: Pick<ConnectionCall, "apiKeyId" | "authMethod" | "chatSessionId" | "requestId"> &
    Partial<Pick<ConnectionCall, "runId" | "toolCallId">>;
  deadline: AbortSignal;
  /**
   * The run a session open for its whole length belongs to: each of its operation exchanges is
   * journaled as it ends ({@link operationJournal}).
   */
  runId?: string;
  /**
   * The model's tool call that run is serving, read as an exchange or a `callTool` starts: journaled
   * on the call, and the origin of a run it launches through this instance's own MCP endpoint.
   */
  toolCallId?: () => string | null;
  /**
   * Whether the tool an exchange calls answers a file (`resultFileTools`), read as it starts: such an
   * answer is read under a larger bound.
   */
  answersFile?: () => boolean;
}

type ProxiedMcpOperationInput = McpOperationInput & {
  /** A credential is read for someone. */
  actor: Actor;
  /** The connection, as a `connection_id` names it; the proxy selects one when omitted. */
  connectionId?: string;
} & (
    | {
        reach: ProxyReach;
        /** The version the exchange is authorized against; the latest published one when omitted. */
        version?: ResolvedIntegrationVersion;
        /** `ProxyCallPath.beforeActivation` */
        beforeActivation?: boolean;
      }
    | { run: ProxyRunSelection }
  );

/**
 * Per MCP exchange (a `tools/list` page or a tool result), bounded like an `api_call` body; the
 * proxy's `max_response_bytes` wins when lower ({@link exchangeBound}).
 */
const MAX_EXCHANGE_BYTES = 2 * 1024 * 1024;

/**
 * The bound of a call whose tool answers a file: 10 MiB of it in base64, written twice (servers
 * repeat their JSON as text and as `structuredContent`), and the JSON around it.
 */
const MAX_FILE_EXCHANGE_BYTES = 28 * 1024 * 1024;

/** The bound a remote server's MCP answer is read under, on every path. */
function exchangeBound(answersFile: boolean): number {
  return Math.min(
    answersFile ? MAX_FILE_EXCHANGE_BYTES : MAX_EXCHANGE_BYTES,
    getCredentialProxyLimits().max_response_bytes,
  );
}

/** An MCP exchange whose answer exceeded the bound it is read under: the server did answer. */
class McpExchangeTooLargeError extends Error {
  constructor(readonly limit: number) {
    super(`an MCP answer exceeds ${limit} bytes`);
    this.name = "McpExchangeTooLargeError";
  }
}

/** The server refused the exchange's credential, or its lack of one (HTTP 401 or 403). */
class McpCredentialRejectedError extends Error {
  /** The scopes the server's `WWW-Authenticate` challenge asks for. */
  readonly requiredScopes: string[] | undefined;
  readonly insufficientScope: boolean;
  constructor(
    readonly status: number,
    challenge: string | null,
    readonly connectionId: string | null,
    /** The proxy's verdict after its forced refresh, on a 401 it judged. */
    readonly credential?: CredentialStatus,
  ) {
    super(`the MCP server refused the call (HTTP ${status})`);
    this.name = "McpCredentialRejectedError";
    this.requiredScopes = requiredScopesFromChallenge(status, challenge);
    this.insufficientScope =
      status === 403 && parseBearerChallenge(challenge ?? "")?.error === "insufficient_scope";
  }
}

/** Pages read of one server's list. */
const MAX_LISTED_PAGES = 20;

/**
 * A server's `tools/list`, page by page ({@link walkPages}), within the bounds above. `invalid`
 * names the entries the listing rejected (`readToolListPage`), each logged with its reason.
 */
export async function listToolPages(
  client: AppstrateMcpClient,
  signal: AbortSignal,
  integrationId: string,
): Promise<{ tools: AppstrateTool[]; truncated: boolean; invalid: string[] }> {
  const tools = new Map<string, AppstrateTool>();
  const invalid = new Set<string>();
  const pages = walkPages(
    "tools/list",
    (cursor) => client.listToolsPage({ ...(cursor !== undefined ? { cursor } : {}), signal }),
    (page) => [...page.tools, ...page.excluded].map(({ name }) => name),
  );
  let read = 0;
  let truncated = false;
  for await (const page of pages) {
    for (const { name, reason } of page.excluded) {
      logger.warn("credential-proxy: MCP tool definition rejected", {
        integrationId,
        name: untrustedText(name),
        reason,
      });
      invalid.add(name);
    }
    for (const tool of page.tools) {
      // A name the platform cannot record (`observedToolNameSchema`) is dropped.
      if (observedToolNameSchema.safeParse(tool.name).success) tools.set(tool.name, tool);
      else
        logger.warn("credential-proxy: MCP tool name out of bounds, dropped", {
          length: tool.name.length,
        });
    }
    if (++read === MAX_LISTED_PAGES || tools.size >= OBSERVED_TOOLS_MAX_COUNT) {
      truncated = page.nextCursor !== undefined;
      break;
    }
  }
  return {
    tools: [...tools.values()].slice(0, OBSERVED_TOOLS_MAX_COUNT),
    truncated: truncated || tools.size > OBSERVED_TOOLS_MAX_COUNT,
    invalid: [...invalid],
  };
}

/**
 * The code a failure reads as in the journal, the one {@link mcpServerFailure} answers, a refused
 * credential by its status; `undefined` for an error that is none of the operation's own.
 */
function failureOutcome(err: unknown): string | undefined {
  if (err instanceof ApiError || err instanceof ProxyCallError) return err.code;
  if (err instanceof McpCredentialRejectedError) return String(err.status);
  return findCause(err, (e) => e instanceof McpExchangeTooLargeError)
    ? "upstream_response_too_large"
    : undefined;
}

/**
 * An exchange that reached the server, or may have: through a connection, its credential may
 * have been sent; `null` on the direct path, which sends none.
 */
interface JournaledExchange {
  connectionId: string | null;
  method: string;
  host: string;
  outcome: string;
  durationMs: number;
  calledAt: Date;
  mcp?: JournaledMcpMessage;
}

/** One `callTool` of a client, one row however many times the client sends it. */
interface ToolCall {
  name: string;
  /** The model's tool call it serves, in a run. */
  toolCallId: string | null;
  started: number;
  /** Each settles with its exchange, never rejecting. */
  exchanges: Promise<void>[];
  /** The last exchange that reached the server. */
  reached?: JournaledExchange;
}

/** The `callTool` an exchange is sent for: several share one session, each its own row. */
const toolCallInFlight = new AsyncLocalStorage<ToolCall>();

/** Journals an exchange as having reached the server: the status it sent, or a failure's code. */
type Reached = (connectionId: string | null, outcome: number | ProxyProblemCode) => void;

/**
 * The journal rows of an operation. A tool call is one row, on every path. What else its session
 * exchanged is one row when it carried no call: the last `tools/list` page that reached the server,
 * else the last exchange that did, whatever its outcome; none when nothing reached it (a catalog
 * served from cache, a refusal before dispatch). In a run, whose session stays open for its length,
 * each page is a row of its own. A row is registered with the audit drain before it is due, so a
 * shutdown waits for what outlives its request.
 */
function operationJournal(input: McpOperationInput, failed: AbortSignal) {
  const { actor, runId } = input;
  const { promise: released, resolve: release } = Promise.withResolvers<void>();
  const inFlight = new Set<Promise<void>>();
  /** The session's row, unless a call or a page already is one. */
  let session: JournaledExchange | undefined;
  let journaled = false;
  let settled = false;

  const write = async (row: JournaledExchange | undefined, toolCallId: string | null = null) => {
    if (!row) return;
    // A run's user may be deleted since; outside a run every caller is someone.
    if (!actor) return void (runId !== undefined && warnRunCallsNotJournaled(runId, 1));
    await recordConnectionCalls([
      {
        ...input.caller,
        ...row,
        orgId: input.scope.orgId,
        spaceId: input.scope.spaceId,
        integrationId: input.integrationId,
        actor,
        runId: runId ?? input.caller.runId ?? null,
        toolCallId: toolCallId ?? input.caller.toolCallId ?? null,
      },
    ]);
  };
  const writeSession = async () => {
    await released;
    await Promise.all(inFlight);
    if (!journaled) await write(session);
  };
  /** The last exchange's row, with what the caller got: an event stream answers after its status. */
  const writeCall = async (
    call: ToolCall,
    work: Promise<CallToolResult>,
    signal: AbortSignal | undefined,
  ) => {
    const end = await toolCallEnd(work, signal);
    const durationMs = Date.now() - call.started;
    await Promise.all(call.exchanges);
    if (!call.reached) return;
    let { outcome } = call.reached;
    if (end.error === null) {
      // The operation failing stops its calls too: that is no choice of the caller's.
      const stopped = end.cause === failed.reason ? undefined : end.outcome;
      // An HTTP refusal says why in its status; a 2xx no answer was read from says nothing.
      const status = outcome.startsWith("2") ? "bad_gateway" : outcome;
      outcome = stopped ?? failureOutcome(end.cause) ?? status;
    }
    const name = observedToolNameSchema.safeParse(call.name).data ?? null;
    await write(
      {
        ...call.reached,
        calledAt: new Date(call.started),
        durationMs,
        outcome,
        mcp: { method: "tools/call", tool: { name, error: end.error } },
      },
      call.toolCallId,
    );
  };

  // In a run, at its end only: the drain would otherwise wait for the run's session itself.
  if (runId === undefined) void trackAudit(writeSession());
  return {
    /** `client`, each `callTool` journaled as its caller gets it. */
    toolCalls: (client: AppstrateMcpClient): AppstrateMcpClient => ({
      ...client,
      callTool(args, options) {
        const call: ToolCall = {
          name: args.name,
          toolCallId: input.toolCallId?.() ?? null,
          started: Date.now(),
          exchanges: [],
        };
        const work = toolCallInFlight.run(call, () => client.callTool(args, options));
        void trackAudit(writeCall(call, work, options?.signal));
        return work;
      },
    }),
    /** `send`, journaled once it calls `reached`. */
    exchange(
      method: string,
      target: string,
      mcpMethod: string | undefined,
      send: (reached: Reached) => Promise<Response>,
    ): Promise<Response> {
      // The session's close is no exchange of the operation.
      if (settled) return send(() => {});
      const started = Date.now();
      const call = mcpMethod === "tools/call" ? toolCallInFlight.getStore() : undefined;
      const listing = mcpMethod === "tools/list";
      const page = listing && runId !== undefined;
      let row: JournaledExchange | undefined;
      const work = send((connectionId, outcome) => {
        row = {
          connectionId,
          method,
          host: templateHost(target),
          outcome: String(outcome),
          durationMs: Date.now() - started,
          calledAt: new Date(started),
          ...(mcpMethod !== undefined ? { mcp: { method: mcpMethod } } : {}),
        };
        if (call) call.reached = row;
        if (call || page) journaled = true;
        else if (listing || session?.mcp?.method !== "tools/list") session = row;
      });
      const ended = () => void inFlight.delete(done);
      const done: Promise<void> = work.then(ended, ended);
      inFlight.add(done);
      call?.exchanges.push(done);
      if (page) void trackAudit(done.then(() => write(row)));
      return work;
    },
    settle(): void {
      if (settled) return;
      settled = true;
      release();
      if (runId !== undefined) void trackAudit(writeSession());
    },
  };
}

export interface McpOperation {
  fetch: typeof fetch;
  /** The deadline, or the operation failing: what every request of the client is bound by. */
  signal: AbortSignal;
  /**
   * `work`, unless an exchange fails the operation first: an answer over the exchange bound, or
   * a 401 or 403. The SDK may swallow either
   * (an SSE stream erroring) and wait for its timeout; the operation answers at once.
   */
  guard<T>(work: Promise<T>): Promise<T>;
  settle(): void;
  /** `client`, each tool call journaled as its caller gets it. */
  journaled(client: AppstrateMcpClient): AppstrateMcpClient;
  /** The HTTP status of the last exchange the server answered, if any did. */
  receivedStatus(): number | undefined;
}

/** One exchange's request, and the operation's hooks into it. */
interface Exchange {
  method: string;
  href: string;
  init: RequestInit | undefined;
  /** The request's own signal joined to the operation's. */
  signal: AbortSignal;
  reached: Reached;
  /** Fails the whole operation (see {@link McpOperation.guard}). */
  fail(err: Error): void;
}

/**
 * The operation around a transport: the standalone GET stream refused (it carries
 * server-initiated messages, which a bounded exchange never reads), every exchange journaled
 * ({@link operationJournal}). The SDK echoes the server's own values (`Mcp-Session-Id`,
 * `nextCursor`), so headers go literally.
 */
function mcpOperation(
  input: McpOperationInput,
  transport: (exchange: Exchange) => Promise<Response>,
): McpOperation {
  const failed = new AbortController();
  const signal = AbortSignal.any([input.deadline, failed.signal]);
  const fail = (err: Error) => failed.abort(err);
  const journal = operationJournal(input, failed.signal);
  let receivedStatus: number | undefined;

  const fetchImpl = (async (target: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (init?.method === "GET") return new Response(null, { status: 405 });
    signal.throwIfAborted();
    const method = init?.method ?? "POST";
    const href = target instanceof Request ? target.url : String(target);
    return journal.exchange(method, href, mcpMethodOf(init?.body), (reached) =>
      transport({
        method,
        href,
        init,
        signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal,
        reached: (connectionId, outcome) => {
          if (typeof outcome === "number") receivedStatus = outcome;
          reached(connectionId, outcome);
        },
        fail,
      }),
    );
  }) as typeof fetch;

  return {
    fetch: fetchImpl,
    signal,
    guard: async (work) => {
      try {
        return await untilAborted(work, failed.signal);
      } catch (err) {
        throw failed.signal.aborted ? failed.signal.reason : err;
      }
    },
    settle: journal.settle,
    journaled: journal.toolCalls,
    receivedStatus: () => receivedStatus,
  };
}

/**
 * One MCP operation spoken over the credential proxy: a `tools/list` listing or one `tools/call`,
 * journaled as one row. No placeholder the literal headers carry reaches a credential.
 */
export function proxiedMcpOperation(input: ProxiedMcpOperationInput): McpOperation {
  return mcpOperation(input, async ({ method, href, init, signal, reached, fail }) => {
    const maxResponseBytes = exchangeBound(input.answersFile?.() ?? false);
    // The run whose loop holds the session, or the one the platform request making it comes from.
    const runId = input.runId ?? input.caller.runId ?? null;
    // A run's exchange with this instance's own MCP endpoint is served in-process and carries what
    // it launches from (`own-mcp-endpoint.ts`).
    const inProcess =
      runId !== null &&
      inProcessOwnOrgMcpFetch(href, input.scope.orgId, () => ({
        runId,
        toolCallId: input.toolCallId?.() ?? input.caller.toolCallId ?? null,
      }));
    let result;
    try {
      result = await proxyCall({
        orgId: input.scope.orgId,
        spaceId: input.scope.spaceId,
        actor: input.actor,
        ...(input.connectionId ? { connectionId: input.connectionId } : {}),
        connectionNaming: "connection_id",
        mcpTransport: true,
        ...("run" in input
          ? { run: input.run }
          : {
              reach: input.reach,
              ...(input.version ? { version: input.version } : {}),
              beforeActivation: input.beforeActivation,
            }),
        integrationId: input.integrationId,
        method,
        target: href,
        headers: Object.fromEntries(new Headers(init?.headers)),
        body: typeof init?.body === "string" ? init.body : null,
        literalHeaders: true,
        maxResponseBytes,
        signal,
        ...(inProcess ? { fetch: inProcess } : {}),
      });
    } catch (err) {
      if (err instanceof ProxyCallError && err.connectionId) reached(err.connectionId, err.code);
      throw err;
    }
    reached(result.connectionId, result.receivedStatus);
    if (result.status === 401 || result.status === 403) {
      fail(
        new McpCredentialRejectedError(
          result.status,
          result.headers.get("www-authenticate"),
          result.connectionId,
          result.credential,
        ),
      );
    }
    const answered = result;
    const relayed = relayAnswer(result.body, {
      request: init?.body,
      headers: result.headers,
      bound: maxResponseBytes,
      truncated: () => answered.truncated === true,
      readFailure: (err) => bodyReadError(err, answered.redactedHost, answered.connectionId),
      fail,
    });
    return new Response(relayed, { status: result.status, headers: result.headers });
  });
}

/** The id of the JSON-RPC request `body` carries, if it is one: a notification awaits none. */
function awaitedResponseId(body: RequestInit["body"]): string | number | undefined {
  if (typeof body !== "string") return undefined;
  try {
    const message: unknown = JSON.parse(body);
    if (typeof message !== "object" || message === null || !("method" in message)) return undefined;
    const id = (message as { id?: unknown }).id;
    return typeof id === "string" || typeof id === "number" ? id : undefined;
  } catch {
    return undefined;
  }
}

/** Whether an event stream's `data` carries the JSON-RPC response to request `id`. */
function answersRequest(data: string, id: string | number): boolean {
  try {
    const message: unknown = JSON.parse(data);
    return (
      typeof message === "object" &&
      message !== null &&
      ("result" in message || "error" in message) &&
      (message as { id?: unknown }).id === id
    );
  } catch {
    return false;
  }
}

/**
 * An answer's body, relayed to the MCP client. Past `bound` (or cut there, `truncated`) it fails
 * the operation; failing mid-read, it fails it too while the response the request awaits has not
 * arrived (a JSON body not ended, an event stream before the event answering its id), since the
 * SDK swallows an event stream's error and would wait for its timeout. Once answered, or for a
 * notification, a broken stream only errors itself: what it answered stands.
 */
export function relayAnswer(
  body: ReadableStream<Uint8Array> | null,
  opts: {
    request: RequestInit["body"];
    headers: Headers;
    bound: number;
    truncated?: () => boolean;
    readFailure: (err: unknown) => Error;
    fail: (err: Error) => void;
  },
): ReadableStream<Uint8Array> | null {
  if (!body) return null;
  const reader = body.getReader();
  const awaited = awaitedResponseId(opts.request);
  const eventStream = opts.headers.get("content-type")?.includes("text/event-stream") === true;
  const decoder = new TextDecoder();
  let answered = awaited === undefined;
  let pending = "";
  let read = 0;
  /** Scans the complete events of `chunk` for the response to the awaited id. */
  const scan = (chunk: Uint8Array) => {
    if (answered || !eventStream) return;
    pending += decoder.decode(chunk, { stream: true });
    const events = pending.split(/\r?\n\r?\n/);
    pending = events.pop() ?? "";
    for (const event of events) {
      const data = event
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, ""))
        .join("\n");
      if (data && answersRequest(data, awaited!)) answered = true;
    }
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const failWith = (err: Error) => {
        opts.fail(err);
        controller.error(err);
        void reader.cancel(err).catch(() => {});
      };
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        chunk = await reader.read();
      } catch (err) {
        if (answered) return controller.error(err);
        return failWith(opts.readFailure(err));
      }
      if (chunk.done) {
        if (opts.truncated?.()) return failWith(new McpExchangeTooLargeError(opts.bound));
        return controller.close();
      }
      read += chunk.value.byteLength;
      if (read > opts.bound) return failWith(new McpExchangeTooLargeError(opts.bound));
      scan(chunk.value);
      controller.enqueue(chunk.value);
    },
    cancel: (reason) => reader.cancel(reason),
  });
}

/** The direct path's egress options, beside the guard's own per-hop host check. */
const DIRECT_EGRESS = {
  // Not `validateHop`: declaring one makes the guard drop the body on a same-host redirect.
  returnRedirect: (url: URL, hop: number) => {
    if (isCleartextToUntrustedHost(url)) {
      throw new SsrfBlockedError(url.hostname, "blocked-scheme", hop);
    }
    return false;
  },
  sensitiveHeaders: ["mcp-session-id"],
} as const satisfies Parameters<typeof egressFetchImpl>[0];

/** @internal Test-only: the redirect rules, for a guard driven with injected DNS and transport. */
export const _directEgressOptionsForTesting = DIRECT_EGRESS;

/**
 * An unauthenticated integration's operation (AFPS §7.2): nothing injected, the egress guard and
 * its https floor on every hop; a 307/308 keeps the body on the same host only (JSON-RPC
 * arguments may be user data), `Mcp-Session-Id` stays with its origin; `beforeExchange` mirrors
 * the proxy's per-exchange activation check; a challenge flags nothing, there is no connection.
 */
export function directMcpOperation(
  input: McpOperationInput & { beforeExchange?: () => Promise<void> },
): McpOperation {
  const egressFetch = egressFetchImpl(DIRECT_EGRESS);
  return mcpOperation(input, async ({ href, init, signal, reached, fail }) => {
    const target = new URL(href);
    /** The typed failure to throw, journaled when a request may have been sent. */
    const failed = (err: unknown): ProxyCallError => {
      const failure = directFailure(err, target.origin);
      if (failure.sent) reached(null, failure.code);
      return failure;
    };
    await input.beforeExchange?.();
    if (isCleartextToUntrustedHost(target)) {
      throw failed(new SsrfBlockedError(target.hostname, "blocked-scheme", 0));
    }
    const bound = exchangeBound(input.answersFile?.() ?? false);
    let res;
    try {
      res = await egressFetch(href, { ...init, signal });
    } catch (err) {
      throw failed(err);
    }
    reached(null, res.status);
    if (res.status === 401 || res.status === 403) {
      fail(new McpCredentialRejectedError(res.status, res.headers.get("www-authenticate"), null));
    }
    const relayed = relayAnswer(res.body, {
      request: init?.body,
      headers: res.headers,
      bound,
      readFailure: (err) => directFailure(err, target.origin),
      fail,
    });
    return new Response(relayed, { status: relayableStatus(res.status), headers: res.headers });
  });
}

/**
 * A failed direct exchange as the proxy's typed error, as `toProxyCallError` (`core.ts`) types
 * the proxied path's: `sent` unless the first hop was refused or could not be resolved.
 */
function directFailure(err: unknown, origin: string): ProxyCallError {
  const server = `The MCP server at ${origin}`;
  if (err instanceof SsrfBlockedError && err.reason !== "too-many-redirects") {
    const unresolvable = err.reason === "resolution-failed";
    const refused = unresolvable ? "could not be resolved" : "the egress guard refuses";
    const detail =
      err.hop > 0
        ? `${server} redirected to ${err.host}, which ${refused}.`
        : unresolvable
          ? upstreamFailureDetail(server, "upstream_unresolvable")
          : `${server} is refused by the egress guard.`;
    return new ProxyCallError(
      unresolvable ? "upstream_unresolvable" : "blocked_target",
      detail,
      undefined,
      err.hop > 0,
    );
  }
  const code = isTimeout(err) ? "upstream_timeout" : "upstream_unreachable";
  return new ProxyCallError(code, upstreamFailureDetail(server, code), undefined, true);
}

/** A deadline reached, at any depth of the error's causes. */
function isTimeout(err: unknown): boolean {
  return findCause(err, (e) => e.name === "TimeoutError") !== undefined;
}

/** Characters kept of any text a server wrote, as a model reads it and as it is logged. */
const MAX_UNTRUSTED_CHARS = 512;

export function untrustedText(text: string): string {
  return text.slice(0, MAX_UNTRUSTED_CHARS);
}

export function isCredentialRejection(err: unknown): boolean {
  const status = err instanceof McpCredentialRejectedError ? err.status : httpStatusOf(err);
  return status === 401 || status === 403;
}

/** JSON-RPC "Invalid params": to a `tools/call`, the server refused its arguments or tool name. */
const JSON_RPC_INVALID_PARAMS = -32602;

/** A page address shown whole or not at all: a cut one leads nowhere. */
const MAX_PAGE_URL_CHARS = 2_048;

/**
 * What two errors no retry clears ask for: a client capability, or a page the user has to open. Its
 * address is the server's own text: only an `https:` one is relayed, with no user part, which could
 * pass for its host.
 */
function serverRequirement(err: unknown): string {
  if (!isMcpProtocolError(err)) return "";
  if (err.code === ProtocolErrorCode.MissingRequiredClientCapability) {
    return (
      " The server requires a client capability the platform does not have: the same call gets the " +
      "same answer, whatever the connection."
    );
  }
  if (err.code === ProtocolErrorCode.UrlElicitationRequired) {
    const elicitations = isPlainObject(err.data) ? err.data.elicitations : undefined;
    const page = (Array.isArray(elicitations) ? elicitations : [])
      .map((entry: unknown) => (isPlainObject(entry) ? URL.parse(String(entry.url)) : null))
      .find(
        (url) =>
          url?.protocol === "https:" &&
          !url.username &&
          !url.password &&
          url.href.length <= MAX_PAGE_URL_CHARS,
      );
    return (
      " The user has to complete a step on a page of the provider before this call can succeed; " +
      "until then it gets the same answer." +
      (page
        ? " The server gives this address, which the platform did not check; only the user may " +
          `decide to open it: ${page.href}`
        : "")
    );
  }
  return "";
}

/** What an exchange carries, which decides what a 401 or 403 asks for. */
export type RemoteAccess =
  | { kind: "connection" }
  | { kind: "unauthenticated" }
  | {
      kind: "served_without_connection";
      connect: ResolutionFieldError;
      /** The connect target's auth: a challenge's scopes outside its catalog are not asked. */
      auth: Parameters<typeof partitionScopesByAuthCatalog>[0];
    };

/** MCP 2025-11-25, Error Handling: a 401, or a 403 `insufficient_scope`, asks for a credential. */
function asksForCredential(status: number, rejected: McpCredentialRejectedError | undefined) {
  return status === 401 || (status === 403 && rejected?.insufficientScope === true);
}

/**
 * The error a failed MCP operation answers: the proxy's own refusal as it is, a server fault as a
 * problem naming the server's origin only, with its `Proxy-Status`. A credential asked of an
 * exchange carrying none ({@link asksForCredential}; else `bad_gateway`): `upstream_authentication_required`
 * without auths, else `upstream_connection_required`. A JSON-RPC error is `upstream_mcp_error`, but Invalid params
 * answered to the `tools/call` itself, which refuses the caller's own request: `upstream_invalid_params`.
 */
export function mcpServerFailure(
  err: unknown,
  input: {
    integrationId: string;
    url: string;
    access: RemoteAccess;
    failed?: string;
    /** Completes the detail of an answer over the exchange bound. */
    tooLarge?: string;
    /** The failure came from the `tools/call` exchange, the session already open. */
    toolCall?: boolean;
    /** The HTTP status of the last exchange the server answered. */
    receivedStatus?: number;
    /** What the caller stops the exchange by: one it cancelled is no failure to log. */
    signal?: AbortSignal;
  },
): Error {
  if (err instanceof ApiError) return err;
  if (err instanceof ProxyCallError) return proxyProblem(err.code, err.message);
  const origin = URL.parse(input.url)?.origin;
  const server = `The MCP server at ${origin}`;
  if (stoppedOutcome(input.signal) !== "cancelled") {
    logger.warn("credential-proxy: remote MCP exchange failed", {
      integrationId: input.integrationId,
      origin,
      error: untrustedText(getErrorMessage(err)),
    });
  }
  // A response generated from the server's answer: its HTTP status, when one was received.
  const protocolError = upstreamProxyStatus({
    error: "http_protocol_error",
    ...(input.receivedStatus !== undefined ? { receivedStatus: input.receivedStatus } : {}),
  });
  const tooLarge = findCause(err, (e) => e instanceof McpExchangeTooLargeError);
  if (tooLarge instanceof McpExchangeTooLargeError) {
    return new ApiError({
      status: 502,
      code: "upstream_response_too_large",
      title: "Upstream Response Too Large",
      detail: `${server} answered with more than ${tooLarge.limit} bytes: ${input.tooLarge ?? "the answer is too large to read"}.`,
      headers: upstreamProxyStatus({ error: "http_response_body_size" }),
    });
  }
  const rejected = err instanceof McpCredentialRejectedError ? err : undefined;
  const status = rejected?.status ?? httpStatusOf(err);
  if (status === 401 || status === 403) {
    const asked = upstreamProxyStatus({ error: "http_protocol_error", receivedStatus: status });
    const withoutCredential =
      input.access.kind === "served_without_connection" || input.access.kind === "unauthenticated";
    if (withoutCredential && !asksForCredential(status, rejected)) {
      return gatewayFault(`${server} refused the call (HTTP 403).`, asked);
    }
    if (input.access.kind === "served_without_connection") {
      const { connect, auth } = input.access;
      const { declared } = partitionScopesByAuthCatalog(auth, rejected?.requiredScopes);
      const requiredScopes = [...new Set([...(connect.required_scopes ?? []), ...declared])];
      return new ApiError({
        status: 502,
        code: "upstream_connection_required",
        title: "Upstream Connection Required",
        detail: `${server} asks for a credential (HTTP ${status}), and no connection of integration '${input.integrationId}' is in reach: connect an account on this integration to call it.`,
        errors: [declared.length > 0 ? { ...connect, required_scopes: requiredScopes } : connect],
        extensions: { upstream_status: status },
        headers: asked,
      });
    }
    if (input.access.kind === "unauthenticated") {
      return new ApiError({
        status: 502,
        code: "upstream_authentication_required",
        title: "Upstream Authentication Required",
        detail:
          `${server} asks for a credential (HTTP ${status}), but the integration declares no authentication: ` +
          "declare the authentication its provider documents on the integration, in the integration editor.",
        extensions: { upstream_status: status },
        headers: asked,
      });
    }
    const credential = rejected?.credential;
    const requiredScopes = rejected?.requiredScopes;
    const connectionId = rejected?.connectionId;
    return new ApiError({
      status: 502,
      code: "upstream_credential_rejected",
      title: "Upstream Credential Rejected",
      detail:
        `${server} refused the connection's credential (HTTP ${status})` +
        (credential?.status === "needs_reconnection"
          ? ": the connection is now flagged for reconnection, and its owner must reconnect it."
          : ": the credential may lack a permission the server requires, or have been revoked; reconnecting the integration renews it.") +
        (requiredScopes ? ` The server asks for the scopes: ${requiredScopes.join(" ")}.` : ""),
      extensions: {
        upstream_status: status,
        ...(requiredScopes ? { required_scopes: requiredScopes } : {}),
        ...(connectionId ? { connection_id: connectionId } : {}),
        ...(credential ? { credential: credentialMember(credential) } : {}),
      },
      headers: upstreamProxyStatus({ receivedStatus: status }),
    });
  }
  if (isRequestTimeout(err) || isTimeout(err)) {
    return proxyProblem("upstream_timeout", upstreamFailureDetail(server, "upstream_timeout"));
  }
  const rpc = jsonRpcErrorOf(err);
  if (rpc) {
    const mcpError = { code: rpc.code, message: untrustedText(rpc.message) };
    const detail = `${server} answered JSON-RPC error ${rpc.code}; \`mcp_error.message\` is its own text.${serverRequirement(err)}`;
    // The server answered valid HTTP carrying a JSON-RPC error: refused params are the
    // caller's request (`http_request_error`), any other error the server's (`http_protocol_error`).
    return rpc.code === JSON_RPC_INVALID_PARAMS && input.toolCall
      ? new ApiError({
          status: 422,
          code: "upstream_invalid_params",
          title: "Upstream Invalid Params",
          detail: `${detail} The server refused the arguments or the tool name.`,
          extensions: { mcp_error: mcpError },
          headers: upstreamProxyStatus({
            error: "http_request_error",
            ...(input.receivedStatus !== undefined ? { receivedStatus: input.receivedStatus } : {}),
          }),
        })
      : new ApiError({
          status: 502,
          code: "upstream_mcp_error",
          title: "Upstream MCP Error",
          detail,
          extensions: { mcp_error: mcpError },
          headers: protocolError,
        });
  }
  // It answered, with something the client cannot take as the result.
  const unusable = invalidResultOf(findCause(err, (e) => invalidResultOf(e) !== undefined));
  if (unusable !== undefined) return gatewayFault(`${server} ${unusable}`, protocolError);
  return gatewayFault(`${server} ${input.failed ?? "did not answer"}.`, protocolError);
}

function gatewayFault(detail: string, headers: Record<string, string>): ApiError {
  return new ApiError({ status: 502, code: "bad_gateway", title: "Bad Gateway", detail, headers });
}
