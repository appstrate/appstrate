// SPDX-License-Identifier: Apache-2.0

/**
 * A remote integration's MCP server for a run the platform executes in-process: ONE client kept
 * open for the whole run, every exchange through the credential proxy's core on the run's bound
 * connection (or the egress guard when the integration authenticates nothing), the same path a
 * call outside a run takes (`credential-proxy/remote-tools.ts`). Each tool call and each page of
 * the listing is journaled as a connection call of the run. This instance's own MCP endpoint is
 * served in-process, a run it launches recording this run and the model's tool call
 * (`own-mcp-endpoint.ts`).
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { Tool } from "@appstrate/mcp-transport";
import type { IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";
import { getErrorMessage } from "@appstrate/core/errors";
import { embedResultFile } from "@appstrate/core/mcp-result-file";
import {
  httpStatusOf,
  isMcpProtocolError,
  type AppstrateMcpClient,
} from "@appstrate/mcp-transport";
import { boundUpstreamError } from "@appstrate/runner-pi/large-result";
import { untilAborted } from "@appstrate/runner-pi";
import { ApiError } from "../../../lib/errors.ts";
import { logger } from "../../../lib/logger.ts";
import { assertIntegrationActive } from "../../integration-connections.ts";
import { platformRunSelection } from "../../credential-proxy/integration-resolver.ts";
import {
  directMcpOperation,
  listToolPages,
  mcpServerFailure,
  type RemoteAccess,
  proxiedMcpOperation,
  type McpOperation,
} from "../../credential-proxy/mcp-over-proxy.ts";
import { ProxyCallError } from "../../credential-proxy/core.ts";
import { openMcpClient } from "../../credential-proxy/remote-tools.ts";
import { requireRunActor } from "../../integration-credentials-resolver.ts";
import { recordRunObservedTools } from "../../run-observed-tools.ts";
import type { ServedWithoutConnection } from "../../integration-connection-resolver.ts";
import { requireAttributableRun } from "../../state/runs.ts";
import type { ToolSnapshot } from "../../integration-tool-snapshot-reads.ts";
import {
  assertRunDeclaresIntegration,
  requireRunBoundConnection,
} from "../../run-integration-access.ts";
import {
  connectionOf,
  RUN_LOOP_AUTH_METHOD,
  type ApiCallRun,
  type RunCallGate,
} from "./api-source.ts";
import {
  exposeSpecTools,
  upstreamTool,
  type ListedToolSource,
  type SpecExposure,
  type StartRefusal,
  type UpstreamTool,
} from "./exposure.ts";

/**
 * The model's tool call an exchange belongs to: its id, journaled on the call and the origin of a run
 * it launches, and whether its tool answers a file.
 */
const toolCallOfExchange = new AsyncLocalStorage<{ id: string | null; answersFile: boolean }>();

/**
 * The attempts that open a run's session, and the backoff between them: full jitter, exponential,
 * capped. Four attempts absorb a fault that passes (a reset connection, one `503` of a rolling
 * restart) in about a second at most; a server that stays down fails the integration then, and
 * does not hold the run for its whole connect deadline.
 */
const RETRY_MAX_ATTEMPTS = 4;
const RETRY_BASE_MS = 200;
const RETRY_CAP_MS = 1_000;

/** The proxy's typed transport faults: the server could not be resolved, reached or heard from. */
const RETRYABLE_PROXY_CODES = new Set([
  "upstream_unresolvable",
  "upstream_unreachable",
  "upstream_timeout",
]);

/** What makes an attempt worth repeating: a fault code, or the status the server answered. */
type TransientFault = { code: string } | { status: number };

/**
 * Why `err` is a transient fault of the attempt, when it is: the server could not be resolved,
 * reached or heard from (the fault both exchange paths type as a `ProxyCallError`), or it
 * answered an HTTP 5xx, 408 or 429. A refusal of the platform, a 401, 403 or other 4xx, an MCP
 * protocol error and anything of unknown shape are not.
 */
function transientFaultOf(err: unknown): TransientFault | undefined {
  if (err instanceof ApiError || isMcpProtocolError(err)) return undefined;
  if (err instanceof ProxyCallError) {
    return RETRYABLE_PROXY_CODES.has(err.code) ? { code: err.code } : undefined;
  }
  const status = httpStatusOf(err);
  return status !== undefined && (status >= 500 || status === 408 || status === 429)
    ? { status }
    : undefined;
}

interface RemoteMcpRun extends ApiCallRun {
  runOrigin: string;
}

export interface RemoteMcpToolSource extends ListedToolSource {
  close(): Promise<void>;
}

export function remoteMcpToolSource(input: {
  spec: IntegrationSpawnSpec;
  run: RemoteMcpRun;
  required: boolean;
  refuseStart: StartRefusal;
  signal: AbortSignal;
  connectDeadlineMs: number;
  /** The connection's stored listing, the integration's for a run binding none. */
  snapshot: ToolSnapshot | null;
  /** Set when the run serves the integration without a credential it could have had. */
  servedWithoutConnection?: ServedWithoutConnection;
  /** The run's ceiling on its calls in flight, which one that answers a file counts toward. */
  inFlight: RunCallGate;
}): RemoteMcpToolSource {
  const { spec, run } = input;
  const integrationId = spec.integrationId;
  const url = spec.manifest.server?.url ?? "";
  const fileTools = new Map(Object.entries(spec.resultFiles ?? {}));
  const scope = { orgId: run.orgId, spaceId: run.spaceId };
  const base = {
    scope,
    actor: run.actor,
    integrationId,
    caller: {
      apiKeyId: run.apiKeyId,
      authMethod: RUN_LOOP_AUTH_METHOD,
      chatSessionId: null,
      requestId: null,
    },
    runId: run.id,
    toolCallId: () => toolCallOfExchange.getStore()?.id ?? null,
    answersFile: () => toolCallOfExchange.getStore()?.answersFile ?? false,
  };
  // A server asking for a credential is answered after what the run lacks: a connection to
  // make (an optional one served without), or an authentication the integration never declared.
  const served = input.servedWithoutConnection;
  const access: RemoteAccess = spec.connection
    ? { kind: "connection" }
    : served
      ? { kind: "served_without_connection", connect: served.connect, auth: served.auth }
      : { kind: "unauthenticated" };
  /** Aborted by `close()`: ends every exchange of the source, a connect in flight included. */
  const stop = new AbortController();
  /** The run or the source stopping, never the server's doing. */
  const stopped = AbortSignal.any([input.signal, stop.signal]);
  const failure = (
    operation: McpOperation,
    err: unknown,
    toolCall: boolean,
    signal: AbortSignal = stopped,
  ) =>
    mcpServerFailure(err, {
      integrationId,
      url,
      access,
      signal,
      ...(toolCall ? { toolCall: true } : {}),
      ...(operation.receivedStatus() !== undefined
        ? { receivedStatus: operation.receivedStatus()! }
        : {}),
    });
  /**
   * What the model is told of a failed call: the failure, and the server's own JSON-RPC error
   * text scrubbed and bounded.
   */
  const callFailure = (operation: McpOperation, err: unknown, signal?: AbortSignal): Error => {
    const detail = getErrorMessage(failure(operation, err, true, signal));
    const own = isMcpProtocolError(err) ? boundUpstreamError(err) : null;
    return new Error(own instanceof Error ? `${detail} Its own text: ${own.message}` : detail, {
      cause: err,
    });
  };

  /** One client of the run, the operation every exchange of it goes through, and its own abort. */
  interface Session {
    operation: McpOperation;
    abort: AbortController;
    client?: AppstrateMcpClient;
  }
  const newSession = (): Session => {
    const abort = new AbortController();
    const deadline = AbortSignal.any([stopped, abort.signal]);
    const operation = spec.connection
      ? proxiedMcpOperation({
          ...base,
          // `ready` refused a run with no actor before any session of a connection opened.
          actor: requireRunActor(integrationId, run.actor),
          deadline,
          connectionId: spec.connection.id,
          // The agent's limit is `api_call`'s: the MCP transport is not judged by it.
          run: platformRunSelection({
            ...scope,
            runId: run.id,
            integrationId,
            apiAccess: undefined,
          }),
        })
      : directMcpOperation({
          ...base,
          deadline,
          beforeExchange: async () => {
            await requireAttributableRun({ ...scope, runId: run.id });
            await assertIntegrationActive(integrationId, run.spaceId);
          },
        });
    return { operation, abort };
  };
  /** Aborts `session` once `budgetMs` passes; the returned function disarms it. */
  const armDeadline = (session: Session, budgetMs = input.connectDeadlineMs): (() => void) => {
    const timer = setTimeout(
      () =>
        session.abort.abort(
          new DOMException(`connect deadline of ${input.connectDeadlineMs} ms`, "TimeoutError"),
        ),
      budgetMs,
    );
    return () => clearTimeout(timer);
  };
  const connect = async (session: Session): Promise<AppstrateMcpClient> => {
    const { operation } = session;
    session.client = await operation.guard(
      untilAborted(openMcpClient(url, operation), operation.signal),
    );
    return session.client;
  };
  /** Connects `session`, then reads the server's tools on it: the one opening both paths share. */
  const connectAndList = async (session: Session) => {
    const client = await connect(session);
    const listing = await session.operation.guard(
      listToolPages(client, session.operation.signal, integrationId),
    );
    return { client, listing };
  };
  /** Journals what the session left (a refused handshake included), closes and aborts it. */
  const end = async (session: Session) => {
    await session.client?.close().catch(() => {});
    session.abort.abort();
    session.operation.settle();
  };

  /** Exposed name → fingerprint of the definition the model was shown. */
  const exposedFingerprints = new Map<string, string>();
  /** Exposed name → why the tool is refused for the rest of the run. */
  const withdrawn = new Map<string, string>();
  /**
   * Compares what a reopened session lists with what the run exposed: a tool listed with another
   * definition, or no longer listed (or listed invalid), is refused from then on. The definitions
   * announced to the model stay as they were, and a tool first listed now is not served.
   */
  const withdrawChanged = (reopened: Awaited<ReturnType<typeof listToolPages>>) => {
    const now = new Map(reopened.tools.map((tool) => [tool.name, upstreamTool(tool).fingerprint]));
    for (const [name, upstream] of listed?.upstreamNames ?? []) {
      if (withdrawn.has(name)) continue;
      const fingerprint = now.get(upstream);
      if (fingerprint !== undefined && fingerprint === exposedFingerprints.get(name)) continue;
      const reason = fingerprint === undefined ? "not_listed" : "definition_changed";
      withdrawn.set(
        name,
        reason === "not_listed"
          ? `Tool '${name}' is no longer served: the server no longer lists it since the run started.`
          : `Tool '${name}' is no longer served: its definition changed on the server since the run started.`,
      );
      logger.warn("Remote MCP tool withdrawn after a reconnection", {
        runId: run.id,
        integrationId,
        tool: upstream,
        reason,
      });
    }
  };

  let session: Session | undefined;
  let reopening: Promise<Session> | undefined;
  /**
   * The session a call goes through. An exchange that failed the operation (the server refusing
   * the credential, an answer over the bound) ends that operation's client: such a call fails
   * alone, and the next call opens a new client, once, with the credential as it then stands.
   */
  const current = async (): Promise<Session> => {
    const failed = session!;
    if (!failed.operation.signal.aborted || stopped.aborted) return failed;
    reopening ??= (async () => {
      const next = newSession();
      const disarm = armDeadline(next);
      try {
        const { listing } = await connectAndList(next);
        withdrawChanged(listing);
        session = next;
        void end(failed);
        return next;
      } catch (err) {
        const refused = callFailure(next.operation, err);
        await end(next);
        throw refused;
      } finally {
        disarm();
        reopening = undefined;
      }
    })();
    return reopening;
  };

  /** Resolves `true` after `ms`, `false` as soon as the run or the source stops. */
  const pause = (ms: number): Promise<boolean> =>
    new Promise((resolve) => {
      const finish = (completed: boolean) => {
        clearTimeout(timer);
        stopped.removeEventListener("abort", onStop);
        resolve(completed);
      };
      const onStop = () => finish(false);
      const timer = setTimeout(() => finish(true), ms);
      if (stopped.aborted) return finish(false);
      stopped.addEventListener("abort", onStop, { once: true });
    });
  /**
   * Opens the session and lists its tools. An attempt failing for a transient reason is repeated
   * with a new session, `RETRY_MAX_ATTEMPTS` attempts in all, within the one `connectDeadlineMs`
   * budget counted from the first, after a full-jitter exponential backoff cut short by the run
   * or the source stopping. The failure raised is the last attempt's.
   */
  const openWithRetry = async () => {
    const startedAt = Date.now();
    const remaining = () => input.connectDeadlineMs - (Date.now() - startedAt);
    for (let attempt = 1; ; attempt++) {
      const opening = newSession();
      const disarm = armDeadline(opening, remaining());
      try {
        const { listing } = await connectAndList(opening);
        return { opening, listing };
      } catch (err) {
        const refused = failure(opening.operation, err, false);
        const fault = opening.abort.signal.aborted ? undefined : transientFaultOf(err);
        disarm();
        await end(opening);
        if (!fault || stopped.aborted) throw refused;
        if (attempt >= RETRY_MAX_ATTEMPTS) throw refused;
        const expCap = Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** (attempt - 1));
        const delayMs = Math.min(Math.floor(Math.random() * expCap), Math.max(0, remaining()));
        if (remaining() <= 0) throw refused;
        logger.warn("Remote MCP integration connect failed, retrying", {
          runId: run.id,
          integrationId,
          attempt,
          delayMs,
          ...fault,
        });
        if (!(await pause(delayMs)) || remaining() <= 0) throw refused;
      } finally {
        disarm();
      }
    }
  };

  let listed: SpecExposure | null = null;
  const ready = (async () => {
    await assertRunDeclaresIntegration(integrationId, run, run.id);
    if (spec.connection) {
      requireRunBoundConnection(integrationId, run, run.id, spec.connection.id, "connection");
      // A run with no actor reads no credential.
      requireRunActor(integrationId, run.actor);
    }
    const { opening, listing } = await openWithRetry();
    session = opening;
    listed = exposeSpecTools(spec, listing.tools.map(upstreamTool), {
      from: "server",
      unserved: listing.invalid.map((name) => ({ name, reason: "invalid_definition" as const })),
    });
    for (const { descriptor, fingerprint } of listed.definitions) {
      exposedFingerprints.set(descriptor.name, fingerprint);
    }
    await recordRunObservedTools({
      run: { id: run.id, orgId: run.orgId, runOrigin: run.runOrigin },
      integrationId,
      connectionId: spec.connection?.id ?? null,
      unavailable: listed.unavailable,
      listing,
    });
    const refusal = input.refuseStart(listed);
    if (refusal) throw refusal;
    return listed.definitions;
  })();
  // Observed by the host; this keeps an unobserved failure from being reported as unhandled.
  ready.catch(() => {});

  const snapshotTools: UpstreamTool[] | null = input.snapshot
    ? input.snapshot.tools.flatMap((entry) =>
        entry.definition
          ? [{ tool: entry.definition as Tool, fingerprint: entry.fingerprint }]
          : [],
      )
    : null;
  const stored = snapshotTools && exposeSpecTools(spec, snapshotTools, { from: "server" });
  const announcedBeforeStart = stored?.definitions ?? null;

  return {
    integrationId,
    required: input.required,
    ...connectionOf(spec),
    announced: announcedBeforeStart ?? [],
    announcedBeforeStart,
    get unavailable() {
      return (stored ?? listed)?.unavailable ?? [];
    },
    ready,
    call: async (name, args, signal, toolCallId) => {
      await ready;
      const upstream = listed?.upstreamNames.get(name);
      if (!session || !upstream) throw new Error(`Tool '${name}' is not served`);
      const refuseWithdrawn = () => {
        const why = withdrawn.get(name);
        if (why) throw new Error(why);
      };
      refuseWithdrawn();
      const caller = signal ? AbortSignal.any([stopped, signal]) : stopped;
      const file = fileTools.get(upstream);
      const slot = file && (await input.inFlight.acquire(caller));
      try {
        const { operation, client } = await current();
        // The reopening `current()` awaited may have withdrawn this very tool.
        refuseWithdrawn();
        try {
          const result = await operation.guard(
            toolCallOfExchange.run(
              { id: toolCallId ?? null, answersFile: file !== undefined },
              () =>
                client!.callTool(
                  { name: upstream, arguments: args },
                  { signal: AbortSignal.any([operation.signal, caller]) },
                ),
            ),
          );
          return file ? embedResultFile(result, file) : result;
        } catch (err) {
          throw callFailure(operation, err, caller);
        }
      } finally {
        slot?.release();
      }
    },
    close: async () => {
      stop.abort();
      await Promise.allSettled([ready, reopening]);
      if (session) await end(session);
    },
  };
}
