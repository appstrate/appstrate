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
import type { ToolSourceDefinition } from "@appstrate/runner-pi";

/** An upstream tool with the fingerprint of the definition it was listed with. */
export interface UpstreamTool {
  tool: Tool;
  fingerprint: string;
}

export const upstreamTool = (tool: Tool): UpstreamTool => ({
  tool,
  fingerprint: toolDefinitionFingerprint(tool),
});

export interface SpecExposure {
  definitions: ToolSourceDefinition[];
  /** Exposed name → upstream name. */
  upstreamNames: Map<string, string>;
  unavailable: { name: string; reason: UnavailableToolReason }[];
}

/**
 * `spec` as its own MCP server's tools are exposed (a local runner's, a remote server's): each
 * `api_call` of the spec, and the `api_upload` of one declaring an upload protocol, is the
 * platform's tool under that name (`api-source.ts`), so a tool of the server listed under
 * one of those names is hidden, and the selection asks the server for none of them.
 */
export function nativeUpstreamSpec(spec: IntegrationSpawnSpec): IntegrationSpawnSpec {
  const served = new Set<string>();
  for (const cfg of spec.apiCalls ?? []) {
    served.add(cfg.toolName);
    if ((cfg.uploadProtocols?.length ?? 0) > 0) served.add(apiUploadToolNameFor(cfg.toolName));
  }
  if (served.size === 0) return spec;
  return {
    ...spec,
    hiddenTools: [...new Set([...(spec.hiddenTools ?? []), ...served])],
    ...(spec.toolAllowlist
      ? { toolAllowlist: spec.toolAllowlist.filter((name) => !served.has(name)) }
      : {}),
  };
}

/**
 * Why `spec` does not expose the upstream tool `listed`: outside the agent's selection
 * (`allowlist`), hidden by the manifest, blocked in the space, or listed with a definition the
 * space has not approved. `null`: the tool is exposed.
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

/**
 * The descriptor `spec` exposes `tool` under, by who listed it: the `platform`'s own tool (an
 * `api_call`) as `{namespace}__{name}` without sanitising; a `server`'s sanitised and stamped; a
 * `sandbox`'s, which its sidecar sanitised and stamped, only renamed.
 */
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
 * one the agent selected is unavailable for that reason, not as unlisted.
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
      if (allowlist?.has(tool.name))
        exposure.unavailable.push({ name: tool.name, reason: exclusion });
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
    // A selection of every tool names no loss, but for a listing cut short.
    if (!allowlist && (exclusion !== null || reason !== "listing_too_large")) continue;
    exposure.unavailable.push({ name, reason: exclusion ?? reason });
  }
  for (const name of allowlist ?? []) {
    if (!seen.has(name)) exposure.unavailable.push({ name, reason: "not_listed" });
  }
  return exposure;
}

/** The exposure of a sandbox's report. */
export interface ReportedExposure {
  definitions: ToolSourceDefinition[];
  /** Exposed name → the name the sidecar serves the tool under. */
  servedNames: Map<string, string>;
  unavailable: SpecExposure["unavailable"];
  /** The reported names that are not the integration's. */
  refused: string[];
}

/**
 * The exposed tools of `spec` among those its runner reports in the sandbox, served there under
 * `runnerNamespace`. A sandbox serves every tool of a runner to whichever run shares it, and is not
 * trusted: a tool is kept only under the runner's namespace and stamped with the integration, once,
 * then exposed by this run's own selection, as a stored listing's is.
 */
export function exposeReportedTools(
  spec: IntegrationSpawnSpec,
  runnerNamespace: string,
  report: Pick<SidecarIntegrationReport, "tools" | "unavailable_tools">,
): ReportedExposure {
  const refused: string[] = [];
  const listed: UpstreamTool[] = [];
  /** Upstream name → the sidecar's. */
  const served = new Map<string, string>();
  for (const { descriptor: reported, fingerprint } of report.tools ?? []) {
    const descriptor = reported as unknown as Tool;
    const stamp = readToolIntegration(descriptor);
    if (
      !descriptor.name.startsWith(`${runnerNamespace}__`) ||
      stamp?.id !== spec.integrationId ||
      served.has(stamp.tool)
    ) {
      refused.push(descriptor.name);
      continue;
    }
    served.set(stamp.tool, descriptor.name);
    listed.push({ tool: { ...descriptor, name: stamp.tool }, fingerprint });
  }
  const { definitions, upstreamNames, unavailable } = exposeSpecTools(spec, listed, {
    from: "sandbox",
    unserved: report.unavailable_tools,
  });
  const servedNames = new Map([...upstreamNames].map(([name, tool]) => [name, served.get(tool)!]));
  return { definitions, servedNames, unavailable, refused };
}

/** Why an integration that started exposes nothing at all to the run, and where to look. */
export function noToolExposedError(spec: IntegrationSpawnSpec): Error {
  const key = `integrations_configuration["${spec.integrationId}"].tools`;
  return new Error(
    spec.toolAllowlist === undefined
      ? `0 tools registered under tools: "*" — nothing callable. The agent selected every upstream tool, so ${key} is not the problem: integration ${spec.integrationId} advertised no tool, or its manifest's hidden_tools suppressed all of them.`
      : `0 tools registered — nothing callable. Check ${key} (it must list at least one tool this integration advertises).`,
  );
}
