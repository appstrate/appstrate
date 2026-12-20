// SPDX-License-Identifier: Apache-2.0

/**
 * A local integration's tools for a run whose loop runs in this process: served by its runner in
 * the run's sandbox, reached through the sandbox sidecar's MCP surface, under the namespace the
 * platform allocated and handed to the sidecar. The tools announced come from the integration's
 * stored listing when there is one, else from the definitions its manifest declares; its real
 * definitions are the sidecar's report (`GET /integrations`), kept only under the spec's namespace
 * and within the exposure the platform applies to a stored listing: the sandbox is not trusted to
 * apply it.
 *
 * A call is sent once: a stream cut midway is the call's error, never a retry. Cancelling a call
 * closes its stream, and the sidecar cancels the runner's call.
 */

import type { Tool } from "@appstrate/mcp-transport";
import type { IntegrationSpawnSpec, SidecarIntegrationReport } from "@appstrate/core/sidecar-types";
import { SIDECAR_LONG_POLL_MAX_MS } from "@appstrate/core/sidecar-types";
import {
  CONNECTION_PARAM,
  isMcpProtocolError,
  readToolIntegration,
} from "@appstrate/mcp-transport";
import { getErrorMessage } from "@appstrate/core/errors";
import type { ToolSource, ToolSourceDefinition } from "@appstrate/runner-pi";
import type { ToolSnapshot } from "../../integration-tool-snapshot-reads.ts";
import { logger } from "../../../lib/logger.ts";
import { recordRunObservedTools } from "../../run-observed-tools.ts";
import { untilAborted } from "../../credential-proxy/mcp-over-proxy.ts";
import {
  SandboxAnswerError,
  SandboxNotReadyError,
  type SandboxSession,
} from "../sandbox-session.ts";
import { connectionOf } from "./api-source.ts";
import { exposeSpecTools, specToolExclusion, upstreamTool, type UpstreamTool } from "./exposure.ts";

/**
 * Least time between two asks of the sidecar's report: one that answers `starting` at once,
 * whatever wait it was asked for, is asked again no sooner.
 */
const READY_POLL_MIN_MS = 250;

/** Most refused names one log line carries. */
const REFUSED_NAMES_LOGGED = 20;

/**
 * The tools of `reported` the platform announces for `spec`: named under its namespace, stamped
 * with its integration, exposed by its selection, hidden tools, space blocks and approved
 * definitions ({@link specToolExclusion}, the rule a stored listing goes through), each name
 * once. A sandbox reporting another integration's or a platform tool's name cannot take it over.
 */
function admittedTools(
  spec: IntegrationSpawnSpec,
  reported: NonNullable<SidecarIntegrationReport["tools"]>,
): { admitted: typeof reported; refused: string[] } {
  const prefix = `${spec.namespace}__`;
  const admitted: typeof reported = [];
  const refused: string[] = [];
  const names = new Set<string>();
  for (const entry of reported) {
    const descriptor = entry.descriptor as unknown as Tool;
    const { name } = descriptor;
    const stamp = readToolIntegration(descriptor);
    const upstream: Tool = { ...descriptor, name: stamp?.tool ?? "" };
    if (
      !name.startsWith(prefix) ||
      names.has(name) ||
      stamp?.id !== spec.integrationId ||
      specToolExclusion(spec, { tool: upstream, fingerprint: entry.fingerprint }) !== null
    ) {
      refused.push(name);
      continue;
    }
    names.add(name);
    admitted.push(entry);
  }
  return { admitted, refused };
}

export interface LocalToolSource extends ToolSource {
  /**
   * The definitions announced before the sandbox starts: the stored listing's, else those the
   * manifest declares. `null`: neither exists; the session waits for {@link ToolSource.ready}.
   */
  readonly announcedBeforeStart: readonly ToolSourceDefinition[] | null;
}

export function localToolSource(input: {
  /** The spec under the namespace the platform allocated, as the sidecar was given it. */
  spec: IntegrationSpawnSpec;
  run: { id: string; orgId: string; runOrigin: string };
  required: boolean;
  /** The run's sandbox, starting: nothing here waits for it but `ready` and a call. */
  session: Promise<SandboxSession>;
  /** The connection's stored listing, the integration's for a run binding none. */
  snapshot: ToolSnapshot | null;
  signal: AbortSignal;
  /**
   * The source's own bound on its start: the sidecar reports this integration started or failed
   * within it, counted from the session's opening.
   */
  readinessDeadlineMs: number;
  /** A required source whose sandbox stopped answering mid-run: the caller stops the run. */
  onLost: (error: Error) => void;
}): LocalToolSource {
  const { spec } = input;
  const integrationId = spec.integrationId;
  const label = spec.connection?.label ?? null;

  /** Whether the sidecar's descriptors carry the connection selector (several connections). */
  let selects = false;
  /**
   * The sidecar's descriptor without the connection selector its own host adds for several
   * connections: the loop's host adds its own, over every source of the integration.
   */
  const withoutSelector = (tool: Tool, connection: string | null): Tool => {
    const properties = tool.inputSchema?.properties;
    if (connection === null || !properties || !(CONNECTION_PARAM in properties)) return tool;
    selects = true;
    const { [CONNECTION_PARAM]: _selector, ...rest } = properties;
    const required = (tool.inputSchema.required ?? []).filter((n) => n !== CONNECTION_PARAM);
    return {
      ...tool,
      inputSchema: {
        ...tool.inputSchema,
        properties: rest,
        ...(required.length > 0 ? { required } : {}),
      },
    };
  };

  const ready = (async () => {
    // The sandbox's start is not interruptible: a run stopped during it stops waiting here.
    const session = await untilAborted(input.session, input.signal);
    if (input.required) void session.lost.then((error) => input.onLost(error));
    const deadline = Date.now() + input.readinessDeadlineMs;
    // Each poll, its request and its answer alike, ends at the deadline: a sidecar answering
    // late, or never, does not hold the source's readiness past its bound.
    const bound = AbortSignal.timeout(input.readinessDeadlineMs);
    const polling = AbortSignal.any([input.signal, bound]);
    let entry: SidecarIntegrationReport | undefined;
    for (;;) {
      input.signal.throwIfAborted();
      const asked = Date.now();
      const remaining = deadline - asked;
      const report = await session
        .integrations(Math.min(remaining, SIDECAR_LONG_POLL_MAX_MS), polling)
        .catch((err: unknown) => {
          if (input.signal.aborted) throw input.signal.reason;
          if (bound.aborted) {
            throw new SandboxNotReadyError(input.run.id, input.readinessDeadlineMs);
          }
          throw err;
        });
      entry = report.integrations.find(
        (i) => i.namespace === spec.namespace && (i.connection_label ?? null) === label,
      );
      if (!entry) {
        throw new Error(`The sandbox does not run integration '${integrationId}'`);
      }
      if (entry.state === "failed") {
        throw new Error(entry.error ?? `Integration '${integrationId}' failed to start`);
      }
      // The sidecar serves its tools once every integration of the sandbox has settled: an
      // entry reported `ready` beside one still `starting` is not callable yet.
      if (entry.state === "ready" && !report.integrations.some((i) => i.state === "starting")) {
        break;
      }
      if (Date.now() >= deadline) {
        throw new SandboxNotReadyError(input.run.id, input.readinessDeadlineMs);
      }
      const early = asked + READY_POLL_MIN_MS - Date.now();
      if (early > 0) await Bun.sleep(Math.min(early, deadline - Date.now()));
    }
    await recordRunObservedTools({
      run: input.run,
      integrationId,
      connectionId: spec.connection?.id ?? null,
      unavailable: entry.unavailable_tools ?? [],
    });
    const { admitted, refused } = admittedTools(spec, entry.tools ?? []);
    if (refused.length > 0) {
      logger.warn("A run's sandbox reported tools outside its integration's exposure", {
        runId: input.run.id,
        integrationId,
        refused: refused.slice(0, REFUSED_NAMES_LOGGED),
        refusedCount: refused.length,
      });
    }
    return admitted.map((t): ToolSourceDefinition => ({
      descriptor: withoutSelector(t.descriptor as unknown as Tool, label),
      fingerprint: t.fingerprint,
    }));
  })();
  // Observed by the host; this keeps an unobserved failure from being reported as unhandled.
  ready.catch(() => {});

  // The fingerprint of a declared definition is the one the server's own listing of it gets
  // (`toolDefinitionFingerprint` of the raw tool), so an unchanged server reports no drift.
  const announcedTools: UpstreamTool[] | null = input.snapshot
    ? input.snapshot.tools.flatMap((entry) =>
        entry.definition
          ? [{ tool: entry.definition as Tool, fingerprint: entry.fingerprint }]
          : [],
      )
    : spec.declaredTools
      ? spec.declaredTools.map((tool) => upstreamTool(tool as Tool))
      : null;
  const announcedBeforeStart = announcedTools
    ? exposeSpecTools(spec, announcedTools, { trusted: false }).definitions
    : null;

  return {
    integrationId,
    required: input.required,
    ...connectionOf(spec),
    announced: announcedBeforeStart ?? [],
    announcedBeforeStart,
    ready,
    call: async (name, args, signal) => {
      const served = await ready;
      if (!served.some((d) => d.descriptor.name === name)) {
        throw new Error(`Tool '${name}' is not served`);
      }
      const session = await untilAborted(input.session, input.signal);
      const lost = session.lostError();
      if (lost) throw lost;
      const callSignal = AbortSignal.any([input.signal, ...(signal ? [signal] : [])]);
      try {
        return await session.callTool(
          // The sidecar's host routes an integration bound to several connections by its selector.
          {
            name,
            arguments: label !== null && selects ? { ...args, [CONNECTION_PARAM]: label } : args,
          },
          callSignal,
        );
      } catch (err) {
        // A server-authored failure, an abort and an answer the platform refused are the call's
        // own outcome; anything else is the sandbox not answering, said as such (the call is
        // never sent again).
        if (callSignal.aborted || isMcpProtocolError(err) || err instanceof SandboxAnswerError) {
          throw err;
        }
        throw (
          session.lostError() ??
          new Error(
            `The sandbox of run ${input.run.id} did not answer the call to '${name}': ${getErrorMessage(err)}`,
          )
        );
      }
    },
  };
}
