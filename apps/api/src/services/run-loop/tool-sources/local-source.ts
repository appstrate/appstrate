// SPDX-License-Identifier: Apache-2.0

/**
 * A local integration's tools for a run whose loop runs in this process: served by its runner in
 * the run's sandbox, reached through the sandbox sidecar's MCP surface, under the namespace the
 * platform allocated. The tools announced come from the definitions its manifest declares, else, in a
 * chat message, from the version's stored listing when it gives any; its real definitions are the sidecar's
 * report (`GET /integrations`), which names every tool of the runner: the run's selection is
 * applied here ({@link exposeReportedTools}), since several runs may share one sandbox.
 *
 * A call is sent once: a stream cut midway is the call's error, never a retry. Cancelling a call
 * closes its stream, and the sidecar cancels the runner's call.
 */

import type { Tool } from "@appstrate/mcp-transport";
import type { IntegrationSpawnSpec, SidecarIntegrationReport } from "@appstrate/core/sidecar-types";
import { SIDECAR_LONG_POLL_MAX_MS } from "@appstrate/core/sidecar-types";
import { CONNECTION_PARAM, isMcpProtocolError } from "@appstrate/mcp-transport";
import { getErrorMessage } from "@appstrate/core/errors";
import { untilAborted } from "@appstrate/runner-pi";
import { boundUpstreamError } from "@appstrate/runner-pi/large-result";
import type { ToolSnapshot } from "../../integration-tool-snapshot-reads.ts";
import { logger } from "../../../lib/logger.ts";
import { recordRunObservedTools } from "../../run-observed-tools.ts";
import {
  SandboxAnswerError,
  SandboxNotReadyError,
  type SandboxSession,
} from "../sandbox-session.ts";
import { connectionOf } from "./api-source.ts";
import {
  exposeReportedTools,
  exposeSpecTools,
  upstreamTool,
  type ListedToolSource,
  type SpecExposure,
  type StartRefusal,
  type UpstreamTool,
} from "./exposure.ts";

/**
 * Least time between two asks of the sidecar's report: one that answers `starting` at once,
 * whatever wait it was asked for, is asked again no sooner.
 */
const READY_POLL_MIN_MS = 250;

/** Most refused names one log line carries. */
const REFUSED_NAMES_LOGGED = 20;

/**
 * A local server that did not start, in the words its sandbox reports: whatever the server wrote
 * on its way down is in them.
 */
export class LocalServerError extends Error {}

/**
 * Whether `spec` asks nothing of its server, which listed `tools`, but what is blocked: a start gives
 * none of it. A selection of named tools says so without any listing.
 */
function asksOnlyBlocked(
  { toolAllowlist, hiddenTools = [], blockedTools = [] }: IntegrationSpawnSpec,
  tools: readonly UpstreamTool[],
): boolean {
  if (toolAllowlist) return toolAllowlist.every((name) => blockedTools.includes(name));
  const offered = tools.map(({ tool }) => tool.name).filter((name) => !hiddenTools.includes(name));
  return offered.length > 0 && offered.every((name) => blockedTools.includes(name));
}

export function localToolSource(input: {
  /** The spec under the namespace the platform allocated. */
  spec: IntegrationSpawnSpec;
  run: { id: string; orgId: string; runOrigin: string };
  required: boolean;
  refuseStart: StartRefusal;
  /** The run's sandbox, starting: nothing here waits for it but `ready` and a call. */
  session: Promise<SandboxSession>;
  /** The listing a message stored of this version, on its connection if it binds one. */
  snapshot: ToolSnapshot | null;
  /** The version whose stored listing its report becomes; absent, it is kept for nobody. */
  listsVersion?: string;
  signal: AbortSignal;
  /**
   * The source's own bound on its start: the sidecar reports this integration started or failed
   * within it, counted from the session's opening.
   */
  readinessDeadlineMs: number;
  /** A required source whose sandbox stopped answering mid-run: the caller stops the run. */
  onLost: (error: Error) => void;
}): ListedToolSource {
  const { spec } = input;
  const integrationId = spec.integrationId;
  /** Its connection's label in the sandbox, once opened. */
  let label: string | null = null;
  /** What the listing it announces from gives of the spec. */
  let exposed: Pick<SpecExposure, "definitions" | "unavailable"> | undefined;
  /** Exposed name → the sidecar's. */
  let servedNames: ReadonlyMap<string, string> = new Map();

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
    const { required = [], ...schema } = tool.inputSchema;
    const kept = required.filter((n) => n !== CONNECTION_PARAM);
    return {
      ...tool,
      inputSchema: {
        ...schema,
        properties: rest,
        ...(kept.length > 0 ? { required: kept } : {}),
      },
    };
  };

  const ready = (async () => {
    // The sandbox's start is not interruptible: a run stopped during it stops waiting here.
    const session = await untilAborted(input.session, input.signal);
    if (input.required) void session.lost.then((error) => input.onLost(error));
    const runner = session.runnerOf(spec);
    label = runner.connectionLabel;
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
        (i) => i.namespace === runner.namespace && (i.connection_label ?? null) === label,
      );
      if (!entry) {
        throw new Error(`The sandbox does not run integration '${integrationId}'`);
      }
      if (entry.state === "failed") {
        throw entry.error
          ? new LocalServerError(entry.error)
          : new Error(`Integration '${integrationId}' failed to start`);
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
    const exposure = exposeReportedTools(spec, runner.namespace, entry);
    exposed ??= exposure;
    await recordRunObservedTools({
      run: input.run,
      integrationId,
      connectionId: spec.connection?.id ?? null,
      unavailable: exposure.unavailable,
      ...(input.listsVersion !== undefined
        ? {
            listing: {
              version: input.listsVersion,
              tools: exposure.listed.map(({ tool }) => withoutSelector(tool, label)),
              fingerprints: new Map(
                exposure.listed.map(({ tool, fingerprint }) => [tool.name, fingerprint]),
              ),
              truncated:
                entry.unavailable_tools?.some(({ reason }) => reason === "listing_too_large") ??
                false,
            },
          }
        : {}),
    });
    const { refused } = exposure;
    if (refused.length > 0) {
      logger.warn("A run's sandbox reported tools that are not its integration's", {
        runId: input.run.id,
        integrationId,
        refused: refused.slice(0, REFUSED_NAMES_LOGGED),
        refusedCount: refused.length,
      });
    }
    const refusal = input.refuseStart(exposure);
    if (refusal) throw refusal;
    servedNames = exposure.servedNames;
    return exposure.definitions.map((definition) => ({
      ...definition,
      descriptor: withoutSelector(definition.descriptor, label),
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
      : // A message whose selection a start would add nothing to: no listing is waited for.
        input.listsVersion !== undefined && !input.required && asksOnlyBlocked(spec, [])
        ? []
        : null;
  if (announcedTools) {
    const known = exposeSpecTools(spec, announcedTools, { from: "server" });
    // A stored listing that gives no tool counts for none: this start lists anew, where a manifest's
    // declaration changes with its version alone.
    if (!input.snapshot || known.definitions.length > 0 || asksOnlyBlocked(spec, announcedTools)) {
      exposed = known;
    }
  }
  const announcedBeforeStart = exposed?.definitions ?? null;

  return {
    integrationId,
    required: input.required,
    ...connectionOf(spec),
    announced: announcedBeforeStart ?? [],
    announcedBeforeStart,
    get unavailable() {
      return exposed?.unavailable ?? [];
    },
    ready,
    call: async (name, args, signal) => {
      await ready;
      const servedName = servedNames.get(name);
      if (servedName === undefined) throw new Error(`Tool '${name}' is not served`);
      const session = await untilAborted(input.session, input.signal);
      const lost = session.lostError();
      if (lost) throw lost;
      const callSignal = AbortSignal.any([input.signal, ...(signal ? [signal] : [])]);
      try {
        return await session.callTool(
          // The sidecar's host routes an integration bound to several connections by its selector.
          {
            name: servedName,
            arguments: label !== null && selects ? { ...args, [CONNECTION_PARAM]: label } : args,
          },
          callSignal,
        );
      } catch (err) {
        // A server-authored failure, an abort and an answer the platform refused are the call's
        // own outcome; anything else is the sandbox not answering, said as such (the call is
        // never sent again).
        if (callSignal.aborted || err instanceof SandboxAnswerError) throw err;
        if (isMcpProtocolError(err)) throw boundUpstreamError(err);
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
