// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * Where a loop's integration tools come from when it runs outside the sandbox (a run's, or a chat
 * turn's): one {@link ToolSource} per integration bound to it, and {@link toolSourceFactories},
 * which turns sources into Pi tools under rules that hold whatever the source is. The model is
 * given the tools announced before anything started, and that list never changes during the
 * loop; a call waits for the source's real definitions, and is refused when its tool is absent
 * from them or changed into a definition nobody approved. No tool of the loop runs before every
 * required source has settled, the harness tools included: a loop whose required source fails to
 * start acted on nothing.
 */

import {
  CONNECTION_PARAM,
  connectionSelectionMessage,
  declaresConnectionParam,
  withConnectionParam,
  type CallToolResult,
  type Tool,
} from "@appstrate/mcp-transport";
import type { UnavailableToolReason } from "@appstrate/core/sidecar-types";
import type { ToolPresentation } from "@appstrate/core/mcp-presentation";
import { getErrorMessage } from "@appstrate/core/errors";
import { mcpToolForwardFactory, type McpToolForwardOptions } from "./mcp-forward.ts";
import type { PiToolResult } from "./pi-tool-result.ts";
import type { ExtensionFactory } from "./pi-sdk.ts";
import type { RuntimeEventEmitter } from "./runtime-event.ts";

/** A tool as a source defines it. */
export interface ToolSourceDefinition {
  /** What the model sees: the exposed name, schema and description. */
  descriptor: Tool;
  /** Identity of the upstream definition the descriptor was made from. */
  fingerprint: string;
}

/** One integration's tools for one loop. */
export interface ToolSource {
  readonly integrationId: string;
  /** A source the loop cannot go without: its failure to start stops the loop. */
  readonly required: boolean;
  /**
   * The connection the source acts on. When several connections of one integration serve a loop,
   * each of its tools is exposed once with a `connection` selector routing to their sources.
   */
  readonly connection?: { label: string; accountId: string | null };
  /** Serves the platform's own `api_call`s: only their results show an upstream status. */
  readonly servesApiCalls?: true;
  /** The definitions announced to the model, known without starting anything. */
  readonly announced: readonly ToolSourceDefinition[];
  /**
   * Started with the loop: the definitions the source really serves. It settles by itself: the
   * source bounds its own start, and rejects with its own error when the start fails, runs past
   * that bound, or the loop's signal aborts. The host sets no deadline of its own over it.
   */
  readonly ready: Promise<readonly ToolSourceDefinition[]>;
  /**
   * Calls the tool exposed as `name`, for the model's call `toolCallId`. A failure throws a message
   * safe to show the model.
   */
  call(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    toolCallId?: string,
  ): Promise<CallToolResult>;
  /** How a call of the tool exposed as `name` with `args` is shown in the transcript. */
  present?(name: string, args: Record<string, unknown>): ToolPresentation | undefined;
}

/** Whether a definition that differs from the announced one may be called. */
export type ToolDefinitionVerdict = "approved" | "pending";

interface ToolSourceLog {
  warn(message: string, data: Record<string, unknown>): void;
}

/** What {@link ToolSourceHostOptions.finishResult} knows of the call it finishes. */
export interface ToolSourceFinishContext {
  toolCallId: string;
  integrationId: string;
  /** The tool's exposed name, as the model called it. */
  toolName: string;
  /** The result comes from a source that {@link ToolSource.servesApiCalls}. */
  servesApiCalls?: true;
  /** The arguments as the model sent them, a `connection` selector included. */
  args: Record<string, unknown>;
  signal?: AbortSignal;
}

/**
 * How {@link toolSourceFactories} hosts its sources. `R`: what `finishResult` returns, a Pi tool
 * result a host may extend with fields of its own; Pi receives it as returned.
 */
export interface ToolSourceHostOptions<R extends PiToolResult = PiToolResult> {
  /** The loop the tools serve (a run's id, a chat turn's): `runId` of `integration_tool.*`. */
  loopId: string;
  /** Receives `integration_tool.called` and `.completed`. Absent: they are not emitted. */
  emit?: RuntimeEventEmitter;
  /** Judges a real definition whose fingerprint differs from the announced one. */
  verdict: (source: ToolSource, definition: ToolSourceDefinition) => Promise<ToolDefinitionVerdict>;
  /** Shapes a call's result for the model. */
  finishResult: (result: CallToolResult, ctx: ToolSourceFinishContext) => Promise<R>;
  /** A required source failed to start: the caller stops the loop. */
  onRequiredFailure: (source: ToolSource, error: unknown) => void;
  log: ToolSourceLog;
}

/** The first required source (in source order) that failed to start, with its own error. */
export interface RequiredSourceFailure {
  integrationId: string;
  error: unknown;
}

/** What {@link toolSourceFactories} returns. */
interface ToolSourceFactories {
  factories: ExtensionFactory[];
  /**
   * Settles with the first required source (in source order) that failed to start, or `null` once
   * every required one is ready; `null` at once when none is required. Never rejects.
   */
  required: Promise<RequiredSourceFailure | null>;
}

/** How a source's start ended. */
type Readiness =
  | { state: "ready"; real: ReadonlyMap<string, ToolSourceDefinition> }
  | { state: "failed"; error: unknown };

/** `work`'s outcome, or `signal`'s reason once it aborts first. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/** One source's definition of an exposed tool, and that source's readiness. */
interface Route {
  source: ToolSource;
  host: ReturnType<typeof hostSource>;
  definition: ToolSourceDefinition;
}

/**
 * The Pi tools of `sources`: one per announced name, the first holder of a name keeping it. The
 * sources of an integration bound to several connections share their names: one tool each, whose
 * `connection` argument picks the source (the sidecar's McpHost does the same).
 */
export function toolSourceFactories<R extends PiToolResult = PiToolResult>(
  sources: readonly ToolSource[],
  opts: ToolSourceHostOptions<R>,
): ToolSourceFactories {
  const labels = new Map<string, Set<string>>();
  for (const { integrationId, connection } of sources) {
    if (!connection) continue;
    const held = labels.get(integrationId) ?? new Set<string>();
    held.add(connection.label);
    labels.set(integrationId, held);
  }
  const multiplexed = (source: ToolSource) =>
    source.connection !== undefined && labels.get(source.integrationId)!.size > 1;

  const hosts = sources.map((source) => ({ source, host: hostSource(source, opts) }));
  const required = requiredGate(hosts);

  const tools = new Map<string, Route[]>();
  for (const { source, host } of hosts) {
    for (const definition of source.announced) {
      const name = definition.descriptor.name;
      const routes = tools.get(name);
      if (!routes) {
        tools.set(name, [{ source, host, definition }]);
        continue;
      }
      const head = routes[0]!.source;
      if (
        multiplexed(source) &&
        head.integrationId === source.integrationId &&
        multiplexed(head) &&
        !routes.some((r) => r.source.connection!.label === source.connection!.label)
      ) {
        routes.push({ source, host, definition });
        continue;
      }
      opts.log.warn("integration tool not exposed: its name is taken", {
        integrationId: source.integrationId,
        tool: name,
        reason: "name_collision" satisfies UnavailableToolReason,
      });
    }
  }
  const factories = [...tools.values()].map((routes) =>
    multiplexed(routes[0]!.source) ? selectorTool(routes, opts) : routeTool(routes[0]!, opts),
  );
  if (sources.some((source) => source.required)) factories.push(requiredGateExtension(required));
  return { factories, required };
}

/**
 * Holds every tool call of the loop, whichever extension registered the tool, until every required
 * source is ready, and blocks it when one failed to start.
 */
function requiredGateExtension(required: Promise<RequiredSourceFailure | null>): ExtensionFactory {
  return (pi) => {
    pi.on("tool_call", async (event, ctx) => {
      const unready = await untilAborted(required, ctx.signal);
      if (!unready) return undefined;
      return {
        block: true,
        reason:
          `Tool '${event.toolName}' is unavailable: required integration ` +
          `'${unready.integrationId}' failed to start (${getErrorMessage(unready.error)}).`,
      };
    });
  };
}

/**
 * Settles with the first required source (in source order) that failed to start, or `null` once
 * every required one is ready: a loop with none required settles at once. It reads the hosts'
 * own outcomes, so a failure is reported to `onRequiredFailure` once.
 */
function requiredGate(
  hosts: ReadonlyArray<{ source: ToolSource; host: ReturnType<typeof hostSource> }>,
): Promise<RequiredSourceFailure | null> {
  return Promise.all(
    hosts
      .filter(({ source }) => source.required)
      .map(async ({ source, host }) => {
        const outcome = await host.settled;
        return outcome.state === "failed"
          ? { integrationId: source.integrationId, error: outcome.error }
          : null;
      }),
  ).then((outcomes) => outcomes.find((outcome) => outcome !== null) ?? null);
}

/** The Pi tool of one source's definition. */
function routeTool<R extends PiToolResult>(
  route: Route,
  opts: ToolSourceHostOptions<R>,
): ExtensionFactory {
  return forwardTool(route.definition.descriptor, opts, {
    selector: false,
    call: (name, args, signal, toolCallId) => route.source.call(name, args, signal, toolCallId),
    route: () => route,
  });
}

/** The Pi tool of one name several connections serve: `connection` names the route. */
function selectorTool<R extends PiToolResult>(
  routes: readonly Route[],
  opts: ToolSourceHostOptions<R>,
): ExtensionFactory {
  const byLabel = new Map(routes.map((r) => [r.source.connection!.label, r]));
  const descriptor = withConnectionParam(
    routes[0]!.definition.descriptor,
    new Map(routes.map((r) => [r.source.connection!.label, r.source.connection!])),
  );
  const select = (args: Record<string, unknown>) => {
    const selected = args[CONNECTION_PARAM];
    return typeof selected === "string" ? byLabel.get(selected) : undefined;
  };
  return forwardTool(descriptor, opts, {
    selector: true,
    call: (name, args, signal, toolCallId) => {
      const { [CONNECTION_PARAM]: _selected, ...rest } = args;
      return select(args)!.source.call(name, rest, signal, toolCallId);
    },
    route: (args) => {
      const route = select(args);
      if (route) return route;
      return connectionSelectionMessage(descriptor.name, args[CONNECTION_PARAM], [
        ...byLabel.keys(),
      ]);
    },
  });
}

/** A Pi tool forwarding to the route its arguments pick, once that route's source admits the call. */
function forwardTool<R extends PiToolResult>(
  descriptor: Tool,
  opts: ToolSourceHostOptions<R>,
  dispatch: {
    /** The tool carries a `connection` selector. */
    selector: boolean;
    call: ToolSource["call"];
    /** The route of a call, or why it has none. */
    route: (args: Record<string, unknown>) => Route | string;
  },
): ExtensionFactory {
  return mcpToolForwardFactory({
    mcp: {
      callTool: (params, options) =>
        dispatch.call(params.name, params.arguments ?? {}, options?.signal, options?.toolCallId),
      readResource: () => Promise.reject(new Error("a tool source serves no resource")),
    } as McpToolForwardOptions["mcp"],
    tool: descriptor,
    runId: opts.loopId,
    // Never read: every call finishes through `finishResult`, which spills nothing.
    workspace: "",
    emit: opts.emit ?? (() => {}),
    present: (args) => {
      const route = dispatch.route(args);
      if (typeof route === "string" || !route.source.present) return undefined;
      const { [CONNECTION_PARAM]: _selected, ...rest } = args;
      return route.source.present(descriptor.name, dispatch.selector ? rest : args);
    },
    plan: async (args, signal) => {
      const route = dispatch.route(args);
      if (typeof route === "string") return { error: route };
      const refusal = await route.host.refusal(route.definition, dispatch.selector, signal);
      if (refusal !== null) return { error: refusal };
      return {
        args,
        finish: (result, toolCallId, signal) =>
          opts.finishResult(result, {
            toolCallId,
            integrationId: route.source.integrationId,
            toolName: descriptor.name,
            ...(route.source.servesApiCalls ? { servesApiCalls: true } : {}),
            args,
            ...(signal ? { signal } : {}),
          }),
      };
    },
  });
}

/** A source's readiness and drift memory for the loop, and the refusal a call meets. */
function hostSource(
  source: ToolSource,
  opts: Pick<ToolSourceHostOptions, "verdict" | "onRequiredFailure" | "log">,
) {
  const { integrationId } = source;
  /** How the source's start ended; never rejects. */
  const settled: Promise<Readiness> = source.ready.then(
    (definitions): Readiness => ({
      state: "ready",
      real: new Map(definitions.map((d) => [d.descriptor.name, d])),
    }),
    (error: unknown): Readiness => {
      if (source.required) opts.onRequiredFailure(source, error);
      else {
        opts.log.warn("integration tool source failed to start", {
          integrationId,
          error: getErrorMessage(error),
        });
      }
      return { state: "failed", error };
    },
  );
  const verdicts = new Map<string, Promise<ToolDefinitionVerdict>>();
  // Changed definitions already returned to the model once: the next call goes through.
  const seen = new Set<string>();
  const logged = new Set<string>();
  const drift = (tool: string, reason: string) => {
    if (logged.has(`${tool}\0${reason}`)) return;
    logged.add(`${tool}\0${reason}`);
    opts.log.warn("integration tool drifted from its announced definition", {
      integrationId,
      tool,
      reason,
    });
  };

  return {
    settled,
    /**
     * Why a call of `announced` is refused, or `null` when it goes through; the call waits for the
     * source's start, no longer than `signal`. `selected`: the call reached `announced` through a
     * `connection` selector.
     */
    async refusal(
      announced: ToolSourceDefinition,
      selected = false,
      signal?: AbortSignal,
    ): Promise<string | null> {
      const name = announced.descriptor.name;
      const state = await untilAborted(settled, signal);
      if (state.state === "failed") {
        return (
          `Tool '${name}' is unavailable: integration '${integrationId}' failed to start ` +
          `(${getErrorMessage(state.error)}).`
        );
      }
      const real = state.real.get(name);
      if (!real) {
        drift(name, "not_listed" satisfies UnavailableToolReason);
        return unavailable(name, integrationId, "not_listed");
      }
      if (selected && declaresConnectionParam(real.descriptor)) {
        // The selector would take the server's own `connection` argument away from it.
        drift(name, "connection_param_conflict");
        return (
          `Tool '${name}' of integration '${integrationId}' is unavailable ` +
          `(connection_param_conflict): it declares a "${CONNECTION_PARAM}" argument itself.`
        );
      }
      if (real.fingerprint === announced.fingerprint) return null;
      const key = `${name}\0${real.fingerprint}`;
      let verdict = verdicts.get(key);
      if (!verdict) {
        const asked = opts.verdict(source, real);
        verdict = asked;
        verdicts.set(key, asked);
        // A verdict that could not be reached is not kept: the next call asks again.
        asked.catch(() => {
          if (verdicts.get(key) === asked) verdicts.delete(key);
        });
      }
      let judged: ToolDefinitionVerdict;
      try {
        judged = await verdict;
      } catch (error) {
        opts.log.warn("integration tool definition could not be judged", {
          integrationId,
          tool: name,
          error: getErrorMessage(error),
        });
        return (
          `Tool '${name}' of integration '${integrationId}' changed since it was announced, and ` +
          `its new definition could not be checked; it was not called.`
        );
      }
      if (judged === "pending") {
        drift(name, "definition_not_approved" satisfies UnavailableToolReason);
        return unavailable(name, integrationId, "definition_not_approved");
      }
      if (seen.has(key)) return null;
      seen.add(key);
      drift(name, "definition_changed");
      return (
        `Tool '${name}' of integration '${integrationId}' changed since it was announced and ` +
        `was not called. Its definition is now: ${JSON.stringify(real.descriptor)}. ` +
        `Call it again with arguments that match this definition.`
      );
    },
  };
}

function unavailable(name: string, integrationId: string, reason: UnavailableToolReason): string {
  return `Tool '${name}' of integration '${integrationId}' is unavailable (${reason}).`;
}
