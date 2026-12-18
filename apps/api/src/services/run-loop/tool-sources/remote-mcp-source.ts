// SPDX-License-Identifier: Apache-2.0

/**
 * A remote integration's MCP server for a run the platform executes in-process: ONE client kept
 * open for the whole run, every exchange through the credential proxy's core on the run's bound
 * connection (or the egress guard when the integration authenticates nothing), the same path a
 * call outside a run takes (`credential-proxy/remote-tools.ts`). Each operation exchange is
 * journaled as a connection call of the run. This instance's own MCP endpoint is served
 * in-process, a run it launches recording this run and the model's tool call (`own-mcp-endpoint.ts`).
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { Tool } from "@appstrate/mcp-transport";
import type { IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";
import { getErrorMessage } from "@appstrate/core/errors";
import { isMcpProtocolError, type AppstrateMcpClient } from "@appstrate/mcp-transport";
import { boundUpstreamError, TokenBudget } from "@appstrate/runner-pi/large-result";
import type { ToolSource, ToolSourceDefinition } from "@appstrate/runner-pi";
import { assertIntegrationActive } from "../../integration-connections.ts";
import { platformRunSelection } from "../../credential-proxy/integration-resolver.ts";
import {
  directMcpOperation,
  listToolPages,
  mcpServerFailure,
  type RemoteAccess,
  proxiedMcpOperation,
  type McpOperation,
  untilAborted,
} from "../../credential-proxy/mcp-over-proxy.ts";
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
import { connectionOf, RUN_LOOP_AUTH_METHOD, type ApiCallRun } from "./api-source.ts";
import { exposeSpecTools, upstreamTool, type SpecExposure, type UpstreamTool } from "./exposure.ts";

/** The model's tool call an exchange belongs to: what a run it launches records as its origin. */
const toolCallOfExchange = new AsyncLocalStorage<string | null>();

interface RemoteMcpRun extends ApiCallRun {
  runOrigin: string;
}

export interface RemoteMcpToolSource extends ToolSource {
  /** `null`: no snapshot to announce from; the session waits for {@link ToolSource.ready}. */
  readonly announcedFromSnapshot: readonly ToolSourceDefinition[] | null;
  close(): Promise<void>;
}

export function remoteMcpToolSource(input: {
  spec: IntegrationSpawnSpec;
  run: RemoteMcpRun;
  required: boolean;
  signal: AbortSignal;
  connectDeadlineMs: number;
  /** The connection's stored listing, the integration's for a run binding none. */
  snapshot: ToolSnapshot | null;
  /** Set when the run serves the integration without a credential it could have had. */
  servedWithoutConnection?: ServedWithoutConnection;
}): RemoteMcpToolSource {
  const { spec, run } = input;
  const integrationId = spec.integrationId;
  const url = spec.manifest.server?.url ?? "";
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
  const failure = (operation: McpOperation, err: unknown, toolCall: boolean) =>
    mcpServerFailure(err, {
      integrationId,
      url,
      access,
      ...(toolCall ? { toolCall: true } : {}),
      ...(operation.receivedStatus() !== undefined
        ? { receivedStatus: operation.receivedStatus()! }
        : {}),
    });
  /**
   * What the model is told of a failed call: the failure, and the server's own JSON-RPC error
   * text scrubbed and bounded.
   */
  const callFailure = (operation: McpOperation, err: unknown): Error => {
    const detail = getErrorMessage(failure(operation, err, true));
    const own = isMcpProtocolError(err)
      ? boundUpstreamError(err, new TokenBudget(), undefined)
      : null;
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
    const deadline = AbortSignal.any([input.signal, stop.signal, abort.signal]);
    const operation = spec.connection
      ? proxiedMcpOperation({
          ...base,
          // `ready` refused a run with no actor before any session of a connection opened.
          actor: requireRunActor(integrationId, run.actor),
          deadline,
          connectionId: spec.connection.id,
          run: platformRunSelection({ ...scope, runId: run.id, integrationId }),
          launchOrigin: () => ({
            runId: run.id,
            toolCallId: toolCallOfExchange.getStore() ?? null,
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
  /** Aborts `session` once the connect deadline passes; the returned function disarms it. */
  const armDeadline = (session: Session): (() => void) => {
    const timer = setTimeout(
      () =>
        session.abort.abort(
          new DOMException(`connect deadline of ${input.connectDeadlineMs} ms`, "TimeoutError"),
        ),
      input.connectDeadlineMs,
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
  /** Journals what the session left (a refused handshake included), closes and aborts it. */
  const end = async (session: Session) => {
    await session.client?.close().catch(() => {});
    session.abort.abort();
    session.operation.settle();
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
    if (!failed.operation.signal.aborted || input.signal.aborted || stop.signal.aborted) {
      return failed;
    }
    reopening ??= (async () => {
      const next = newSession();
      const disarm = armDeadline(next);
      try {
        await connect(next);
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

  let listed: SpecExposure | null = null;
  const ready = (async () => {
    await assertRunDeclaresIntegration(integrationId, run, run.id);
    if (spec.connection) {
      requireRunBoundConnection(integrationId, run, run.id, spec.connection.id, "connection");
      // A run with no actor reads no credential.
      requireRunActor(integrationId, run.actor);
    }
    const opening = newSession();
    const disarm = armDeadline(opening);
    let listing;
    try {
      const client = await connect(opening);
      listing = await opening.operation.guard(
        listToolPages(client, opening.operation.signal, integrationId),
      );
    } catch (err) {
      const refused = failure(opening.operation, err, false);
      await end(opening);
      throw refused;
    } finally {
      disarm();
    }
    session = opening;
    listed = exposeSpecTools(spec, listing.tools.map(upstreamTool), {
      trusted: false,
      invalid: listing.invalid,
    });
    await recordRunObservedTools({
      run: { id: run.id, orgId: run.orgId, runOrigin: run.runOrigin },
      integrationId,
      connectionId: spec.connection?.id ?? null,
      unavailable: listed.unavailable,
      listing,
    });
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
  const announcedFromSnapshot = snapshotTools
    ? exposeSpecTools(spec, snapshotTools, { trusted: false }).definitions
    : null;

  return {
    integrationId,
    required: input.required,
    ...connectionOf(spec),
    announced: announcedFromSnapshot ?? [],
    announcedFromSnapshot,
    ready,
    call: async (name, args, signal, toolCallId) => {
      await ready;
      const upstream = listed?.upstreamNames.get(name);
      if (!session || !upstream) throw new Error(`Tool '${name}' is not served`);
      const { operation, client } = await current();
      try {
        return await operation.guard(
          toolCallOfExchange.run(toolCallId ?? null, () =>
            client!.callTool(
              { name: upstream, arguments: args },
              { signal: AbortSignal.any([operation.signal, ...(signal ? [signal] : [])]) },
            ),
          ),
        );
      } catch (err) {
        throw callFailure(operation, err);
      }
    },
    close: async () => {
      stop.abort();
      await Promise.allSettled([ready, reopening]);
      if (session) await end(session);
    },
  };
}
