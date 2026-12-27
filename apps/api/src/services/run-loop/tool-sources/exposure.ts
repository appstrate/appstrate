// SPDX-License-Identifier: Apache-2.0

/**
 * Which of an integration's upstream tools a run exposes, and under which descriptor: the
 * agent's selection, the manifest's hidden tools, the space's blocks, then the approved
 * definitions.
 */

import type { Tool } from "@appstrate/mcp-transport";
import type {
  IntegrationSpawnSpec,
  SidecarIntegrationReport,
  UnavailableToolReason,
} from "@appstrate/core/sidecar-types";
import { apiUploadToolNameFor } from "@appstrate/core/integration";
import { allocateMcpToolName } from "@appstrate/core/naming";
import {
  exposeTool,
  readToolIntegration,
  toolDefinitionFingerprint,
  toolExclusion,
  withToolIntegration,
} from "@appstrate/mcp-transport";
import type { ToolSource, ToolSourceDefinition } from "@appstrate/runner-pi";

/** An upstream tool with the fingerprint of the definition it was listed with. */
export interface UpstreamTool {
  tool: Tool;
  fingerprint: string;
}

export const upstreamTool = (tool: Tool): UpstreamTool => ({
  tool,
  fingerprint: toolDefinitionFingerprint(tool),
});

/** What a source's own start asks of its caller: why it may not start on `exposure`, if so. */
export type StartRefusal = (
  exposure: Pick<SpecExposure, "definitions" | "unavailable">,
) => Error | null;

export interface SpecExposure {
  definitions: ToolSourceDefinition[];
  /** Exposed name → upstream name. */
  upstreamNames: Map<string, string>;
  unavailable: { name: string; reason: UnavailableToolReason }[];
}

/** A source whose tools are its server's: known from a stored or declared listing, or its own first. */
export interface ListedToolSource extends ToolSource {
  /**
   * The definitions announced before it starts. `null`: no listing is known; the session waits for
   * {@link ToolSource.ready}.
   */
  readonly announcedBeforeStart: readonly ToolSourceDefinition[] | null;
  /** The tools the listing it announced from leaves out, empty until one is known. */
  readonly unavailable: SpecExposure["unavailable"];
}

/** The platform's own tools of `spec`: each `api_call`, and the `api_upload` of one that uploads. */
export function apiToolNames(spec: Pick<IntegrationSpawnSpec, "apiCalls">): string[] {
  return (spec.apiCalls ?? []).flatMap(({ toolName, uploadProtocols }) =>
    uploadProtocols?.length ? [toolName, apiUploadToolNameFor(toolName)] : [toolName],
  );
}

/**
 * `spec` as its own MCP server's tools are exposed (a local runner's, a remote server's): the
 * selection asks the server for none of the tools the platform serves itself (`api-source.ts`).
 * A tool the server lists under such a name is in the spec's `hiddenTools` or `blockedTools`.
 */
export function nativeUpstreamSpec(spec: IntegrationSpawnSpec): IntegrationSpawnSpec {
  if (!spec.toolAllowlist) return spec;
  const served = new Set(apiToolNames(spec));
  return { ...spec, toolAllowlist: spec.toolAllowlist.filter((name) => !served.has(name)) };
}

/**
 * Why `spec` does not expose the upstream tool `listed`: outside the agent's selection
 * (`allowlist`), hidden by the manifest, blocked in the space, or listed with a definition the
 * organization has not approved. `null`: the tool is exposed.
 */
function specToolExclusion(
  spec: IntegrationSpawnSpec,
  { tool, fingerprint }: UpstreamTool,
): "allowlist" | UnavailableToolReason | null {
  const exclusion = toolExclusion(
    tool.name,
    spec.toolAllowlist ? new Set(spec.toolAllowlist) : null,
    new Set(spec.hiddenTools ?? []),
    new Set(spec.blockedTools ?? []),
  );
  if (exclusion !== null) return exclusion;
  const fingerprints = spec.approvedToolFingerprints;
  // Own-property lookup: a tool named `constructor` never reads Object.prototype, and with a
  // map in play `__proto__` (which a record parse drops) is never admitted.
  const approved =
    fingerprints && Object.hasOwn(fingerprints, tool.name) ? fingerprints[tool.name] : undefined;
  if (
    (fingerprints !== undefined && tool.name === "__proto__") ||
    (approved !== undefined && !approved.includes(fingerprint))
  ) {
    return "definition_not_approved";
  }
  return null;
}

/** `tool` as `spec` exposes it: only a `server`'s is sanitised, a `sandbox`'s being so already. */
function exposedDescriptor(
  spec: IntegrationSpawnSpec,
  tool: Tool,
  from: "platform" | "server" | "sandbox",
  isTaken: (name: string) => boolean,
): { descriptor: Tool } | { exclusion: "name_collision" } {
  if (from === "platform") {
    const descriptor = { ...tool, name: `${spec.namespace}__${tool.name}` };
    return { descriptor: withToolIntegration(descriptor, spec.integrationId, tool) };
  }
  if (from === "server") {
    return exposeTool(tool, {
      integrationId: spec.integrationId,
      namespace: spec.namespace,
      isTaken,
    });
  }
  try {
    return {
      descriptor: { ...tool, name: allocateMcpToolName(spec.namespace, tool.name, isTaken) },
    };
  } catch {
    return { exclusion: "name_collision" };
  }
}

/**
 * The exposed tools of `spec` among `listed`. `unserved` names the listed entries that cannot be
 * served, with the reason (a definition `readToolListPage` rejected, a listing over its bound):
 * one the agent selected is unavailable for that reason, not as unlisted. A selection of every
 * tool (no allowlist) names its losses only when they leave the run no tool of the integration.
 */
export function exposeSpecTools(
  spec: IntegrationSpawnSpec,
  listed: readonly UpstreamTool[],
  opts: {
    from: "platform" | "server" | "sandbox";
    unserved?: readonly { name: string; reason: UnavailableToolReason }[];
  },
): SpecExposure {
  const allowlist = spec.toolAllowlist ? new Set(spec.toolAllowlist) : null;
  const exposure: SpecExposure = { definitions: [], upstreamNames: new Map(), unavailable: [] };
  const seen = new Set<string>();
  /** Losses under a selection of every tool. */
  const unnamed: SpecExposure["unavailable"] = [];
  for (const upstream of listed) {
    const { tool, fingerprint } = upstream;
    if (seen.has(tool.name)) continue;
    seen.add(tool.name);
    const exclusion = specToolExclusion(spec, upstream);
    if (exclusion === "allowlist") continue;
    if (exclusion === "definition_not_approved") {
      exposure.unavailable.push({ name: tool.name, reason: exclusion });
      continue;
    }
    if (exclusion !== null) {
      if (allowlist) exposure.unavailable.push({ name: tool.name, reason: exclusion });
      else if (exclusion !== "hidden_tools") unnamed.push({ name: tool.name, reason: exclusion });
      continue;
    }
    const exposed = exposedDescriptor(spec, tool, opts.from, (name) =>
      exposure.upstreamNames.has(name),
    );
    if ("exclusion" in exposed) {
      exposure.unavailable.push({ name: tool.name, reason: exposed.exclusion });
      continue;
    }
    exposure.definitions.push({ descriptor: exposed.descriptor, fingerprint });
    exposure.upstreamNames.set(exposed.descriptor.name, tool.name);
  }
  const hidden = new Set(spec.hiddenTools ?? []);
  const blocked = new Set(spec.blockedTools ?? []);
  for (const { name, reason } of opts.unserved ?? []) {
    // A name also listed with a usable definition was judged above.
    if (seen.has(name)) continue;
    seen.add(name);
    const exclusion = toolExclusion(name, allowlist, hidden, blocked);
    if (exclusion === "allowlist") continue;
    const loss = { name, reason: exclusion ?? reason };
    // A listing cut short is named even beside the tools it still gives.
    if (allowlist || loss.reason === "listing_too_large") exposure.unavailable.push(loss);
    else if (exclusion !== "hidden_tools") unnamed.push(loss);
  }
  if (exposure.definitions.length === 0 && !spec.apiCalls?.length) {
    exposure.unavailable.push(...unnamed);
  }
  for (const name of allowlist ?? []) {
    if (!seen.has(name)) exposure.unavailable.push({ name, reason: "not_listed" });
  }
  return exposure;
}

export interface ReportedExposure {
  definitions: ToolSourceDefinition[];
  /** Exposed name → the name the sidecar serves the tool under. */
  servedNames: Map<string, string>;
  unavailable: SpecExposure["unavailable"];
  /** The reported names that are not the integration's. */
  refused: string[];
  /** The integration's tools under the names its server lists, with their raw definitions' identity. */
  listed: UpstreamTool[];
}

/**
 * The exposed tools of `spec` among all those its runner reports, served under `runnerNamespace`.
 * A sandbox is not trusted: a tool counts once, under that namespace and with the integration's
 * stamp. It is judged by the name its server lists, the one a selection, a block or an approval records.
 */
export function exposeReportedTools(
  spec: IntegrationSpawnSpec,
  runnerNamespace: string,
  report: Pick<SidecarIntegrationReport, "tools" | "unavailable_tools">,
): ReportedExposure {
  const refused: string[] = [];
  const listed: UpstreamTool[] = [];
  /** Listed name → the sidecar's. */
  const served = new Map<string, string>();
  for (const { descriptor: reported, listed_name: name, fingerprint } of report.tools ?? []) {
    const descriptor = reported as unknown as Tool;
    if (
      !descriptor.name.startsWith(`${runnerNamespace}__`) ||
      readToolIntegration(descriptor)?.id !== spec.integrationId ||
      served.has(name)
    ) {
      refused.push(descriptor.name);
      continue;
    }
    served.set(name, descriptor.name);
    listed.push({ tool: { ...descriptor, name }, fingerprint });
  }
  const { definitions, upstreamNames, unavailable } = exposeSpecTools(spec, listed, {
    from: "sandbox",
    unserved: report.unavailable_tools,
  });
  const servedNames = new Map([...upstreamNames].map(([name, tool]) => [name, served.get(tool)!]));
  return { definitions, servedNames, unavailable, refused, listed };
}

export function noToolExposedError(spec: IntegrationSpawnSpec): Error {
  const key = `integrations_configuration["${spec.integrationId}"].tools`;
  return new Error(
    spec.toolAllowlist === undefined
      ? `0 tools registered under tools: "*" — nothing callable. The agent selected every upstream tool, so ${key} is not the problem: integration ${spec.integrationId} advertised no tool, or its manifest's hidden_tools suppressed all of them.`
      : `0 tools registered — nothing callable. Check ${key} (it must list at least one tool this integration advertises).`,
  );
}
