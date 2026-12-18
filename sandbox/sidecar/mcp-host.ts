// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * Multiplexing MCP host.
 *
 * The sidecar exposes a single `/mcp` endpoint to the platform. Inside, it
 * aggregates the tools of the run's local MCP servers, each a runner reached
 * over its `SubprocessTransport` (notion-mcp, filesystem-mcp, etc.).
 *
 * Every tool is namespaced as `{namespace}__{tool}` to avoid
 * collisions and to stay within `MCP_TOOL_NAME_MAX_LENGTH` (56), which leaves
 * headroom under OpenAI/Anthropic's 64-char tool name regex for downstream
 * re-prefixing.
 *
 * What this module owns:
 *   - The {@link McpHost} class — registry of upstream MCP clients plus
 *     a snapshot of their advertised tools; `buildTools()` produces the flat
 *     `AppstrateToolDefinition[]` the sidecar's `/mcp` serves.
 *   - The `notifications/message` → CloudEvents transducer hook.
 *
 * What it deliberately does NOT own:
 *   - Spawning subprocesses (the runtime adapter owns their lifecycle).
 *   - Trust-isolation primitives — UID, namespaces, seccomp, cgroups.
 *     Deployment-side; this module just consumes the already-isolated
 *     SubprocessTransport.
 */

import { isMcpProtocolError } from "@appstrate/mcp-transport";
import { assistantVisibleMcpResult, mirrorStructuredContent } from "@appstrate/core/mcp-result";
import { normaliseMcpToolNamespace } from "@appstrate/core/naming";
import { mcpNamespaceSlot } from "@appstrate/afps-shared/mcp-naming";
import type { IntegrationSpawnSpec, UnavailableTool } from "@appstrate/core/sidecar-types";
import {
  CONNECTION_PARAM,
  connectionLabels,
  connectionSelectionMessage,
  declaresConnectionParam,
  exposeTool,
  notifyDetached,
  scrubSecretMaterial,
  toolDefinitionFingerprint,
  toolExclusion,
  withConnectionParam,
  type AppstrateMcpClient,
  type AppstrateRequestExtra,
  type AppstrateTool,
  type AppstrateToolDefinition,
  type CallToolResult,
  type ExcludedTool,
  type Progress,
} from "@appstrate/mcp-transport";
import { logger } from "./logger.ts";
import {
  boundUpstreamError,
  budgetMcpToolResult,
  type ToolOutputBudgetDeps,
} from "@appstrate/runner-pi/large-result";

/** Cap on a relayed progress `message`: upstream-controlled text bound for the agent. */
const RELAYED_PROGRESS_MESSAGE_MAX_CHARS = 1024;

/** At most one relayed progress per call per window: each relay restarts the agent's timeout. */
const PROGRESS_RELAY_WINDOW_MS = 1000;

interface ProgressRelay {
  onProgress(update: Progress): void;
  /** Ends the relay: the pending value is dropped, the window timer cleared. */
  close(): void;
}

/**
 * Relays upstream progress under the agent's own token, so its client's timeout restarts too.
 * Untrusted: a value that does not increase is dropped (MCP requires progress to increase).
 */
function relayProgress(extra: AppstrateRequestExtra): ProgressRelay | undefined {
  const progressToken = extra._meta?.progressToken;
  if (progressToken === undefined) return undefined;
  let highest = -Infinity;
  let pending: Progress | undefined;
  let windowTimer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  const send = ({ progress, total, message }: Progress) => {
    notifyDetached(
      extra,
      {
        method: "notifications/progress",
        params: {
          progressToken,
          progress,
          ...(total !== undefined ? { total } : {}),
          ...(message !== undefined
            ? {
                // By code point, so the cut never splits a surrogate pair.
                message: Array.from(message).slice(0, RELAYED_PROGRESS_MESSAGE_MAX_CHARS).join(""),
              }
            : {}),
        },
      },
      (err) =>
        logger.debug("mcp: progress relay to the agent failed", {
          error: err instanceof Error ? err.message : String(err),
        }),
    );
    windowTimer = setTimeout(endWindow, PROGRESS_RELAY_WINDOW_MS);
  };
  const endWindow = () => {
    windowTimer = undefined;
    const next = pending;
    pending = undefined;
    if (next) send(next);
  };

  return {
    onProgress(update) {
      if (closed || !(update.progress > highest)) return;
      highest = update.progress;
      if (windowTimer === undefined) send(update);
      else pending = update;
    },
    close() {
      closed = true;
      pending = undefined;
      if (windowTimer !== undefined) clearTimeout(windowTimer);
      windowTimer = undefined;
    },
  };
}

interface McpHostUpstream {
  /** Remaining provisioning budget for the initial catalogue request. */
  listSignal?: AbortSignal;
  /** Package id of the integration this upstream serves; stamped on each of its tools. */
  integrationId: string;
  /** Stable identifier for this upstream — appears in tool name prefix. */
  namespace: string;
  /** Connected client (any transport). */
  client: AppstrateMcpClient;
  /** The bound connection this upstream serves; its label is the selector value. */
  connection?: Pick<NonNullable<IntegrationSpawnSpec["connection"]>, "label" | "accountId">;
  /**
   * Agent-declared MCP tool allowlist. When set, only
   * tools whose ORIGINAL name (as advertised by the upstream's
   * `tools/list`) appears here are registered with the host; excluded
   * tools are silently dropped (with an audit log) so the agent's LLM
   * never sees a tool it isn't authorised to call.
   *
   * `undefined` (default) allows every tool. Empty `[]` is a valid explicit "register nothing".
   */
  allowedTools?: readonly string[];
  /**
   * R8a defensive filter — names from the integration manifest's
   * `hidden_tools` field. Applied AFTER `allowedTools`: a tool that
   * survives the allowlist is still dropped if it appears here. This
   * mirrors the install-time `resolveIntegrationToolCatalog` policy
   * (which already excludes hidden tools from the agent's selection),
   * adding a runtime-side guarantee that the same names can never reach
   * the agent even when fixtures / direct DB writes bypass install-time
   * validation. `undefined` / empty = no extra filtering.
   */
  hiddenTools?: readonly string[];
  /**
   * Names the space blocks: dropped like `hiddenTools`, reported as `blocked_in_space` when the
   * agent selected them. A name that is also hidden stays reported as hidden.
   */
  blockedTools?: readonly string[];
  /**
   * Approved definitions of the gated tools (name → fingerprints, `[]` = none approved): every
   * selected tool holding an approval, and the undeclared tools of a closed catalog. A listed tool
   * in the map is exposed only when the fingerprint of its RAW definition is among them; a tool
   * absent from the map is never gated.
   */
  approvedToolFingerprints?: Readonly<Record<string, readonly string[]>>;
}

interface McpHostOptions {
  /** Sink for `notifications/message` from third-party servers. */
  onLog?: (event: { source: string; level: "info" | "warn"; data: unknown }) => void;
  /** Run-scoped budget applied to every upstream result. */
  outputBudget?: ToolOutputBudgetDeps;
  /**
   * The namespaces are the slots the platform allocated (`SIDECAR_NAMESPACES=given`): a namespace
   * `mcpNamespaceSlot` would change (not normalised, or colliding with a held slot) is refused,
   * never re-slotted, so a tool name the platform computed is the name the sidecar serves.
   */
  givenNamespaces?: boolean;
}

/** A tool the host does not expose; an `invalid_definition`'s `detail` is for the run log only. */
export interface HostUnavailableTool extends UnavailableTool {
  detail?: string;
}

/** What {@link McpHost.register} did with one upstream. */
export interface McpHostRegistration {
  /** The ALLOCATED namespace — the `{namespace}__` prefix of every tool the upstream exposes. */
  namespace: string;
  unavailable: HostUnavailableTool[];
  /** Tools the host refused that the `"*"` wildcard admitted: named in the run log, not a loss. */
  refused: HostUnavailableTool[];
  /** The definitions the upstream listed that a client can read, before the host's filtering. */
  listed: readonly AppstrateTool[];
}

/** `null` keys only a connect run's sole upstream, which never gains a sibling route. */
type ConnectionKey = string | null;

interface ToolRoute {
  client: AppstrateMcpClient;
  accountId: string | null;
  originalName: string;
}

function connectionSelectionError(
  toolName: string,
  received: unknown,
  labels: readonly string[],
): CallToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: connectionSelectionMessage(toolName, received, labels) }],
  };
}

/**
 * Multiplexing host — aggregates tools from N upstream MCP clients.
 *
 * Lifecycle:
 *   1. `register({ namespace, client, connection })` — ingest one upstream.
 *      Calls `listTools()` on the client and snapshots the descriptors.
 *   2. Tool dispatch: `tools/call` routes by (tool name, connection label);
 *      every tool of a namespace served by several connections carries the
 *      selector of {@link withConnectionParam}, one route or many.
 *   3. `dispose()` — closes every client. Idempotent.
 *
 * The host renames each upstream tool to `{namespace}__{name}` and
 * applies tool-poisoning sanitisation (length caps + hidden-Unicode
 * stripping) before advertising it to the agent. Descriptors that
 * exceed the schema-size cap after sanitisation are rejected.
 */
export class McpHost {
  // Raw requested namespace → allocated slot + its labels. Raw, so sibling connections
  // reuse the slot while two packages sharing a slug still get `_2`.
  private readonly namespaceSlots = new Map<string, { slot: string; labels: Set<ConnectionKey> }>();
  private readonly toolToNamespace = new Map<string, string>();
  // Per-tool → per-connection-label → owning client.
  private readonly toolRoutes = new Map<string, Map<ConnectionKey, ToolRoute>>();
  // Slot → ORIGINAL upstream name → final name, so a later connection lands
  // on the name the first one got, fallback and suffix included.
  private readonly siblingNames = new Map<string, Map<string, string>>();
  // Every distinct client registered — closed on dispose.
  private readonly clients = new Set<AppstrateMcpClient>();
  private readonly toolDescriptors: AppstrateTool[] = [];
  private readonly options: McpHostOptions;
  private disposed = false;

  constructor(options: McpHostOptions = {}) {
    this.options = options;
  }

  /**
   * Ingest an upstream MCP server. Its `tools/list` is snapshotted once, here: server-side
   * `notifications/tools/list_changed` are not tracked, so the boot listing is the pinned
   * definition for the run. The registration carries the ALLOCATED namespace — the
   * normalised slug, possibly disambiguated with a `_2`/`_3`/… suffix on collision — and the tools
   * the agent selected that the upstream does not expose, with the reason.
   */
  async register(upstream: McpHostUpstream): Promise<McpHostRegistration> {
    if (this.disposed) throw new Error("McpHost: cannot register after dispose()");
    const baseNamespace = normaliseNamespace(upstream.namespace);
    if (!baseNamespace) {
      throw new Error(`McpHost: namespace '${upstream.namespace}' is empty after normalisation`);
    }
    // Per integrations spec §5.4.5: collision between two integrations
    // sharing the same last-segment slug (e.g. `@official/gmail` vs
    // `@vendor/gmail`) → auto-suffix `_2`, `_3`, … with an audit log,
    // instead of throwing. Throwing would let one badly-named package
    // gate every install of any other package sharing its slug.
    const label: ConnectionKey = upstream.connection?.label ?? null;
    const slot = this.namespaceSlots.get(upstream.namespace);
    // Invariant: a duplicate label would leave one connection unaddressable.
    if (slot?.labels.has(label)) {
      throw new Error(
        `McpHost: duplicate connection ${JSON.stringify(label)} for ${JSON.stringify(upstream.namespace)} — two spawn specs of one integration cannot share a label`,
      );
    }
    const normalisedNs = mcpNamespaceSlot(
      upstream.namespace,
      new Map([...this.namespaceSlots].map(([requested, held]) => [requested, held.slot])),
    );
    if (this.options.givenNamespaces && normalisedNs !== upstream.namespace) {
      throw new Error(
        `McpHost: namespace ${JSON.stringify(upstream.namespace)} is not the slot the platform allocates (it would be ${JSON.stringify(normalisedNs)})`,
      );
    }
    if (slot) slot.labels.add(label);
    else
      this.namespaceSlots.set(upstream.namespace, { slot: normalisedNs, labels: new Set([label]) });
    const effectiveUpstream: McpHostUpstream = { ...upstream, namespace: normalisedNs };
    this.clients.add(effectiveUpstream.client);
    if (!slot && normalisedNs !== baseNamespace) {
      this.options.onLog?.({
        source: `host:${normalisedNs}`,
        level: "warn",
        data: {
          event: "namespace_disambiguated",
          requestedNamespace: upstream.namespace,
          base: baseNamespace,
          allocated: normalisedNs,
        },
      });
    }

    // Capture the upstream's MCP identity snapshot (`server/discover` or `initialize`) so operator
    // dashboards can audit which third-party server version is actually
    // wired (versions on disk drift from versions on the wire), and so
    // we can skip `tools/list` against a server that didn't advertise
    // the `tools` capability — JSON-RPC error round-trips on every
    // register would otherwise add a per-server failure mode.
    const serverVersion = effectiveUpstream.client.getServerVersion();
    const capabilities = effectiveUpstream.client.getServerCapabilities();
    this.options.onLog?.({
      source: `host:${normalisedNs}`,
      level: "info",
      data: {
        event: "upstream_registered",
        serverInfo: serverVersion ?? null,
        // `modern` (2026-07-28, stateless) or `legacy` (`initialize`), and the revision.
        protocol: effectiveUpstream.client.getProtocol() ?? null,
        capabilities: capabilities ?? null,
      },
    });

    // A server that does not advertise tools has none to list: no point asking.
    const noTools = !!capabilities && !capabilities.tools;
    let tools: AppstrateTool[] = [];
    let excluded: ExcludedTool[] = [];
    if (!noTools) {
      upstream.listSignal?.throwIfAborted();
      ({ tools, excluded } = await effectiveUpstream.client.listTools(
        upstream.listSignal ? { signal: upstream.listSignal } : undefined,
      ));
    }
    // Pre-filter against the agent-declared allowlist
    // before any sanitisation / registration. The check uses the
    // ORIGINAL upstream tool name; namespacing happens downstream and
    // wouldn't survive a Set lookup against the agent's declared names.
    const allowlist = upstream.allowedTools ? new Set<string>(upstream.allowedTools) : null;
    // R8a defensive filter — `hidden_tools` exclusion runs AFTER the
    // allowlist (a tool that survives the allowlist can still be hidden).
    // Empty set = no extra exclusion. Original-name matching, same as
    // the allowlist, so authors declare names exactly as the upstream
    // advertises them.
    const hiddenSet = upstream.hiddenTools ? new Set<string>(upstream.hiddenTools) : null;
    const blockedSet = upstream.blockedTools ? new Set<string>(upstream.blockedTools) : null;
    const listedNames = new Set([...tools, ...excluded].map((tool) => tool.name));
    const unavailable: HostUnavailableTool[] = [...new Set(upstream.allowedTools ?? [])]
      .filter((name) => !listedNames.has(name))
      .map((name) => ({ name, reason: "not_listed" as const }));
    const refused: HostUnavailableTool[] = [];
    const excludedBySelection = (
      name: string,
      exclusion: NonNullable<ReturnType<typeof toolExclusion>>,
    ) => {
      this.options.onLog?.({
        source: `host:${normalisedNs}`,
        level: "info",
        data: { event: `tool_excluded_by_${exclusion}`, originalName: name },
      });
      // A hidden tool nobody selected is not a loss; only a selected one is reported.
      if (
        (exclusion === "hidden_tools" || exclusion === "blocked_in_space") &&
        allowlist?.has(name)
      ) {
        unavailable.push({ name, reason: exclusion });
      }
    };
    const rejected = (
      name: string,
      reason: "invalid_definition" | "name_collision",
      detail?: string,
    ) => {
      this.options.onLog?.({
        source: `host:${normalisedNs}`,
        level: "warn",
        data: {
          event: "tool_rejected",
          reason,
          namespace: normalisedNs,
          originalName: name,
          ...(detail === undefined ? {} : { detail }),
        },
      });
      // Only a tool the agent selected is a loss; an unrestricted selection names none.
      (allowlist?.has(name) ? unavailable : refused).push({
        name,
        reason,
        ...(detail === undefined ? {} : { detail }),
      });
    };
    for (const { name, reason } of excluded) {
      const exclusion = toolExclusion(name, allowlist, hiddenSet, blockedSet);
      if (exclusion === null) rejected(name, "invalid_definition", reason);
      else excludedBySelection(name, exclusion);
    }
    // A name listed twice is judged once, on its first occurrence: a later duplicate must not
    // add a contradictory effect (admitted and unavailable, or a second route) for one name.
    const seenNames = new Set<string>();
    const admitted = tools.filter((tool) => {
      if (seenNames.has(tool.name)) return false;
      seenNames.add(tool.name);
      const exclusion = toolExclusion(tool.name, allowlist, hiddenSet, blockedSet);
      if (exclusion === null) {
        // Only a tool with an entry in the map is fingerprinted.
        // Own-property lookup: a tool named `constructor` must not resolve to Object.prototype.
        const fingerprints = upstream.approvedToolFingerprints;
        const approved =
          fingerprints && Object.hasOwn(fingerprints, tool.name)
            ? fingerprints[tool.name]
            : undefined;
        // Zod's record parse drops an own `__proto__` key, so that name can never carry an entry:
        // with a map in play it is never admitted rather than read as "declared, ungated".
        const unrepresentable = fingerprints !== undefined && tool.name === "__proto__";
        if (
          !unrepresentable &&
          (approved === undefined || approved.includes(toolDefinitionFingerprint(tool)))
        ) {
          return true;
        }
        this.options.onLog?.({
          source: `host:${normalisedNs}`,
          level: "warn",
          data: { event: "tool_excluded_by_definition_not_approved", originalName: tool.name },
        });
        unavailable.push({ name: tool.name, reason: "definition_not_approved" });
        return false;
      }
      excludedBySelection(tool.name, exclusion);
      return false;
    });
    // A slot served by several connections puts the selector on every tool it
    // holds, so none of them may declare `connection` itself.
    const slotLabels = this.labelsBySlot().get(normalisedNs) ?? new Set<string>();
    if (admitted.length > 0 && [...slotLabels].some((other) => other !== label)) {
      const conflicting = [
        ...admitted,
        ...this.toolDescriptors.filter((d) => this.toolToNamespace.get(d.name) === normalisedNs),
      ].find(declaresConnectionParam);
      if (conflicting) {
        throw new Error(
          `McpHost: connection_param_conflict — tool ${JSON.stringify(conflicting.name)} already declares a "${CONNECTION_PARAM}" property, so the per-connection selector cannot be injected`,
        );
      }
    }
    // Another connection of the slot exposing the tool gets a route on the name it got.
    const claim = (originalName: string): boolean => {
      const sibling = this.siblingName(normalisedNs, originalName, label);
      if (sibling === undefined) return false;
      this.toolRoutes.get(sibling)!.set(label, this.routeFor(effectiveUpstream, originalName));
      this.options.onLog?.({
        source: `host:${normalisedNs}`,
        level: "info",
        data: { event: "tool_connection_route_added", name: sibling, connection: label },
      });
      return true;
    };
    for (const tool of admitted) {
      // A claimed tool needs no name of its own.
      if (claim(tool.name)) continue;
      const exposure = exposeTool(tool, {
        integrationId: upstream.integrationId,
        namespace: normalisedNs,
        isTaken: (name) => this.toolToNamespace.has(name),
      });
      if ("exclusion" in exposure) {
        rejected(tool.name, exposure.exclusion);
        continue;
      }
      const descriptor = exposure.descriptor;
      if (exposure.reduced.length > 0) {
        this.options.onLog?.({
          source: `host:${normalisedNs}`,
          level: "warn",
          data: {
            event: "tool_descriptor_reduced",
            namespace: normalisedNs,
            originalName: tool.name,
            name: descriptor.name,
            reduced: exposure.reduced,
          },
        });
      }
      const finalName = descriptor.name;
      if (finalName !== `${normalisedNs}__${tool.name}`) {
        this.options.onLog?.({
          source: `host:${normalisedNs}`,
          level: "info",
          data: { event: "tool_name_rewritten", originalName: tool.name, name: finalName },
        });
      }
      this.toolToNamespace.set(finalName, normalisedNs);
      this.toolRoutes.set(
        finalName,
        new Map([[label, this.routeFor(effectiveUpstream, tool.name)]]),
      );
      this.toolDescriptors.push(descriptor);
      const siblings = this.siblingNames.get(normalisedNs) ?? new Map<string, string>();
      this.siblingNames.set(normalisedNs, siblings);
      if (!siblings.has(tool.name)) siblings.set(tool.name, finalName);
    }

    return { namespace: normalisedNs, unavailable, refused, listed: tools };
  }

  private routeFor(upstream: McpHostUpstream, originalName: string): ToolRoute {
    return {
      client: upstream.client,
      accountId: upstream.connection?.accountId ?? null,
      originalName,
    };
  }

  /** The name another connection of this slot gave `originalName`, when this label can join it. */
  private siblingName(
    slot: string,
    originalName: string,
    label: ConnectionKey,
  ): string | undefined {
    const name = this.siblingNames.get(slot)?.get(originalName);
    return name !== undefined && !this.toolRoutes.get(name)!.has(label) ? name : undefined;
  }

  /** Per slot, the labels of the connections holding at least one route in it. */
  private labelsBySlot(): Map<string, Set<string>> {
    const bySlot = new Map<string, Set<string>>();
    for (const [name, routes] of this.toolRoutes) {
      const slot = this.toolToNamespace.get(name)!;
      const labels = bySlot.get(slot) ?? new Set<string>();
      for (const label of connectionLabels(routes)) labels.add(label);
      bySlot.set(slot, labels);
    }
    return bySlot;
  }

  /** The slot allocated to a requested namespace, `undefined` before its first registration. */
  slotOf(requestedNamespace: string): string | undefined {
    return this.namespaceSlots.get(requestedNamespace)?.slot;
  }

  /**
   * The tools exposed under `namespace`, each with the name its server gave it. The descriptor is
   * the one registered; {@link buildTools} adds the connection selector when several connections
   * share the namespace.
   */
  exposedTools(namespace: string): Array<{ descriptor: AppstrateTool; originalName: string }> {
    const exposed: Array<{ descriptor: AppstrateTool; originalName: string }> = [];
    for (const descriptor of this.toolDescriptors) {
      if (this.toolToNamespace.get(descriptor.name) !== namespace) continue;
      const [route] = this.toolRoutes.get(descriptor.name)!.values();
      exposed.push({ descriptor, originalName: route!.originalName });
    }
    return exposed;
  }

  /** Routes, not descriptors: a second connection adds no descriptor but is not zero tools. */
  routeCount(): number {
    let total = 0;
    for (const routes of this.toolRoutes.values()) total += routes.size;
    return total;
  }

  /** The tools the sidecar's `/mcp` serves, each dispatching `tools/call` to its upstream. */
  buildTools(): AppstrateToolDefinition[] {
    const labelsBySlot = this.labelsBySlot();
    const tools: AppstrateToolDefinition[] = [];
    for (const desc of this.toolDescriptors) {
      const routes = this.toolRoutes.get(desc.name)!;
      const forward = async (
        route: ToolRoute,
        args: Record<string, unknown>,
        extra: AppstrateRequestExtra,
      ): Promise<CallToolResult> => {
        const relay = relayProgress(extra);
        const budget = this.options.outputBudget;
        let result: CallToolResult;
        try {
          result = await route.client.callTool(
            { name: route.originalName, arguments: args },
            {
              ...(extra.signal ? { signal: extra.signal } : {}),
              ...(relay ? { onProgress: relay.onProgress } : {}),
            },
          );
        } catch (err) {
          // A JSON-RPC error message (or an HTTP body a transport echoes) is tool text too.
          if (extra.signal?.aborted || (err instanceof Error && err.name === "AbortError"))
            throw err;
          const bounded = budget ? boundUpstreamError(err, budget.tokenBudget, extra.signal) : err;
          if (isMcpProtocolError(err)) throw bounded;
          return {
            isError: true,
            content: [
              {
                type: "text",
                text:
                  bounded instanceof Error
                    ? scrubSecretMaterial(bounded.message)
                    : "Upstream MCP tool call failed",
              },
            ],
          };
        } finally {
          relay?.close();
        }
        const visible = { ...mirrorStructuredContent(assistantVisibleMcpResult(result)) };
        if (budget) {
          const store = budget.blobStore;
          visible.content = visible.content.map((block) => {
            if (block.type !== "resource_link") return block;
            const uri = store.link(block.uri, route.client);
            return uri
              ? { ...block, uri }
              : { type: "text", text: "Resource link exceeds the supported URI length." };
          });
        }
        return budget ? budgetMcpToolResult(visible, budget, desc.name) : visible;
      };
      // One connection: the upstream descriptor as is. Several: every tool of the
      // slot names its connection, so a call always states the account it acts on.
      if (labelsBySlot.get(this.toolToNamespace.get(desc.name)!)!.size < 2) {
        const [sole] = [...routes.values()];
        tools.push({
          descriptor: desc,
          handler: async (args, extra) => forward(sole!, args, extra),
        });
        continue;
      }
      const labels = connectionLabels(routes);
      tools.push({
        descriptor: withConnectionParam(desc, routes),
        handler: async (args, extra): Promise<CallToolResult> => {
          const { [CONNECTION_PARAM]: selected, ...rest } = args;
          const route = typeof selected === "string" ? routes.get(selected) : undefined;
          if (!route) return connectionSelectionError(desc.name, selected, labels);
          return forward(route, rest, extra);
        },
      });
    }
    return tools;
  }

  /** Close every upstream. Idempotent. */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    await Promise.all(
      [...this.clients].map((c) =>
        c.close().catch(() => {
          // Swallow close errors — we're tearing down; the caller
          // already learned the run is over.
        }),
      ),
    );
    this.namespaceSlots.clear();
    this.toolToNamespace.clear();
    this.toolRoutes.clear();
    this.siblingNames.clear();
    this.clients.clear();
    this.toolDescriptors.length = 0;
  }
}

/**
 * Normalise an upstream namespace into the snake_case form expected by
 * the V3 tool-name regex. Returns `""` when the input is empty or
 * contains nothing usable.
 */
export function normaliseNamespace(raw: string): string {
  return normaliseMcpToolNamespace(raw);
}
