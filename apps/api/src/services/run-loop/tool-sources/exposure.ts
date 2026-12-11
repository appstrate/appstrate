// SPDX-License-Identifier: Apache-2.0

/**
 * Which of an integration's upstream tools a run exposes, and under which descriptor: the
 * agent's selection, the manifest's hidden tools, the space's blocks, then the approved
 * definitions, in the order the sidecar's host applies them.
 */

import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { IntegrationSpawnSpec, UnavailableToolReason } from "@appstrate/core/sidecar-types";
import {
  exposeTool,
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
 * The exposed tools of `spec` among `listed`. A `trusted` tool is the platform's own (an
 * `api_call`): exposed under `{namespace}__{name}` without sanitising.
 */
export function exposeSpecTools(
  spec: IntegrationSpawnSpec,
  listed: readonly UpstreamTool[],
  opts: { trusted: boolean },
): SpecExposure {
  const allowlist = spec.toolAllowlist ? new Set(spec.toolAllowlist) : null;
  const hidden = new Set(spec.hiddenTools ?? []);
  const blocked = new Set(spec.blockedTools ?? []);
  const fingerprints = spec.approvedToolFingerprints;
  const exposure: SpecExposure = { definitions: [], upstreamNames: new Map(), unavailable: [] };
  const seen = new Set<string>();
  for (const { tool, fingerprint } of listed) {
    if (seen.has(tool.name)) continue;
    seen.add(tool.name);
    const exclusion = toolExclusion(tool.name, allowlist, hidden, blocked);
    if (exclusion === "allowlist") continue;
    if (exclusion !== null) {
      if (allowlist?.has(tool.name))
        exposure.unavailable.push({ name: tool.name, reason: exclusion });
      continue;
    }
    // Own-property lookup: a tool named `constructor` never reads Object.prototype, and with a
    // map in play `__proto__` (which a record parse drops) is never admitted.
    const approved =
      fingerprints && Object.hasOwn(fingerprints, tool.name) ? fingerprints[tool.name] : undefined;
    if (
      (fingerprints !== undefined && tool.name === "__proto__") ||
      (approved !== undefined && !approved.includes(fingerprint))
    ) {
      exposure.unavailable.push({ name: tool.name, reason: "definition_not_approved" });
      continue;
    }
    const exposed = opts.trusted
      ? {
          descriptor: withToolIntegration(
            { ...tool, name: `${spec.namespace}__${tool.name}` },
            spec.integrationId,
            tool,
          ),
        }
      : exposeTool(tool, {
          integrationId: spec.integrationId,
          namespace: spec.namespace,
          isTaken: (name) => exposure.upstreamNames.has(name),
        });
    if ("exclusion" in exposed) {
      exposure.unavailable.push({ name: tool.name, reason: exposed.exclusion });
      continue;
    }
    exposure.definitions.push({ descriptor: exposed.descriptor, fingerprint });
    exposure.upstreamNames.set(exposed.descriptor.name, tool.name);
  }
  for (const name of allowlist ?? []) {
    if (!seen.has(name)) exposure.unavailable.push({ name, reason: "not_listed" });
  }
  return exposure;
}
