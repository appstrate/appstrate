// SPDX-License-Identifier: Apache-2.0

/**
 * Per-integration readiness, served by `GET /integrations?wait_ms=`.
 *
 * One entry per spawn spec, in spec order, each `starting` until its own boot settles: `ready`
 * with the tools it exposes, or `failed` with its (scrubbed) error. One spec failing leaves every
 * other spec's state as its own boot made it.
 *
 * An entry carries at most `OBSERVED_TOOLS_MAX_COUNT` tools within `OBSERVED_TOOLS_MAX_BYTES`, the
 * bounds the platform reads this answer with: a tool past them, in listing order (a descriptor
 * larger than the whole budget included), is named in `unavailable_tools` as `listing_too_large`
 * and the platform never offers it.
 */

import {
  toolDefinitionFingerprint,
  type AppstrateTool,
  type AppstrateToolDefinition,
} from "@appstrate/mcp-transport";
import {
  OBSERVED_TOOLS_MAX_BYTES,
  OBSERVED_TOOLS_MAX_COUNT,
  type IntegrationSpawnSpec,
  type SidecarIntegrationReport,
  type SidecarIntegrationsReport,
  type UnavailableTool,
} from "@appstrate/core/sidecar-types";

type ReportedTool = NonNullable<SidecarIntegrationReport["tools"]>[number];

/**
 * Keep `entry`'s tools within the report's bounds, in order; each one past them moves to its
 * `unavailable_tools` as `listing_too_large`, under the name its server gave it (`serverName`).
 */
function bound(
  entry: Pick<SidecarIntegrationReport, "tools" | "unavailable_tools">,
  serverName: ReadonlyMap<string, string>,
): void {
  if (!entry.tools) return;
  const encoder = new TextEncoder();
  let bytes = 2; // "[]"
  const kept: ReportedTool[] = [];
  const left: UnavailableTool[] = [];
  for (const tool of entry.tools) {
    const size = encoder.encode(JSON.stringify(tool)).byteLength + (kept.length > 0 ? 1 : 0);
    if (kept.length >= OBSERVED_TOOLS_MAX_COUNT || bytes + size > OBSERVED_TOOLS_MAX_BYTES) {
      const name = tool.descriptor.name;
      left.push({ name: serverName.get(name) ?? name, reason: "listing_too_large" });
      continue;
    }
    bytes += size;
    kept.push(tool);
  }
  if (left.length === 0) return;
  entry.tools = kept;
  entry.unavailable_tools = [...(entry.unavailable_tools ?? []), ...left];
}

export class IntegrationReadiness {
  private readonly entries: SidecarIntegrationReport[];
  /** Per entry, the name each exposed tool has on its server. */
  private readonly serverNames: Map<string, string>[];
  private waiters: Array<() => void> = [];

  constructor(specs: readonly IntegrationSpawnSpec[]) {
    this.entries = specs.map((spec) => ({
      integration_id: spec.integrationId,
      namespace: spec.namespace,
      ...(spec.connection ? { connection_label: spec.connection.label } : {}),
      state: "starting",
    }));
    this.serverNames = specs.map(() => new Map());
  }

  /**
   * Spec `index` is ready under `namespace`. `exposed` are the host's tools of the namespace with
   * the name their server gave them; `listed` the definitions the server listed, whose fingerprint
   * is the one the platform's catalog approves. A tool no server listed is fingerprinted as
   * exposed, under its server name.
   */
  ready(
    index: number,
    namespace: string,
    exposed: ReadonlyArray<{ descriptor: AppstrateTool; originalName: string }>,
    listed: readonly AppstrateTool[],
    unavailable: readonly UnavailableTool[],
  ): void {
    const byName = new Map(listed.map((tool) => [tool.name, tool]));
    const tools = {
      tools: exposed.map(({ descriptor, originalName }) => ({
        descriptor: descriptor as unknown as ReportedTool["descriptor"],
        fingerprint: toolDefinitionFingerprint(
          byName.get(originalName) ?? { ...descriptor, name: originalName },
        ),
      })),
      ...(unavailable.length > 0 ? { unavailable_tools: [...unavailable] } : {}),
    };
    const serverNames = this.serverNames[index];
    if (!serverNames) return;
    for (const { descriptor, originalName } of exposed)
      serverNames.set(descriptor.name, originalName);
    bound(tools, serverNames);
    this.settle(index, { namespace, state: "ready", ...tools });
  }

  failed(index: number, error: string): void {
    this.settle(index, { state: "failed", error });
  }

  /** The whole boot threw before any spec settled on its own: every spec still starting failed. */
  bootFailed(error: string): void {
    this.entries.forEach((entry, index) => {
      if (entry.state === "starting") this.failed(index, error);
    });
  }

  /**
   * Replace each ready descriptor with the one the host finally serves (the connection selector
   * of a namespace several connections share is added once every connection registered). A tool the
   * host does not serve in the end (one declaring that selector itself) is `invalid_definition`.
   */
  finalize(tools: readonly AppstrateToolDefinition[]): void {
    const served = new Map(tools.map((tool) => [tool.descriptor.name, tool.descriptor]));
    for (const [index, entry] of this.entries.entries()) {
      const serverNames = this.serverNames[index] ?? new Map<string, string>();
      const unserved: UnavailableTool[] = [];
      entry.tools = entry.tools?.filter((tool) => {
        const { name } = tool.descriptor;
        const descriptor = served.get(name);
        if (descriptor) tool.descriptor = descriptor as unknown as ReportedTool["descriptor"];
        else unserved.push({ name: serverNames.get(name) ?? name, reason: "invalid_definition" });
        return descriptor !== undefined;
      });
      if (unserved.length > 0) {
        entry.unavailable_tools = [...(entry.unavailable_tools ?? []), ...unserved];
      }
      bound(entry, serverNames);
    }
  }

  report(): SidecarIntegrationsReport {
    return { integrations: this.entries.map((entry) => structuredClone(entry)) };
  }

  /** Resolves once no spec is starting, or after `waitMs`, or when `signal` aborts. */
  async settled(waitMs: number, signal?: AbortSignal): Promise<void> {
    if (!this.entries.some((entry) => entry.state === "starting") || waitMs <= 0) return;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        this.waiters = this.waiters.filter((waiter) => waiter !== done);
        resolve();
      };
      const timer = setTimeout(done, waitMs);
      signal?.addEventListener("abort", done, { once: true });
      this.waiters.push(done);
    });
  }

  private settle(index: number, update: Partial<SidecarIntegrationReport>): void {
    const entry = this.entries[index];
    if (!entry || entry.state !== "starting") return;
    Object.assign(entry, update);
    if (!this.entries.some((candidate) => candidate.state === "starting")) {
      for (const waiter of [...this.waiters]) waiter();
    }
  }
}
