// SPDX-License-Identifier: Apache-2.0

/**
 * Which of an integration's upstream tools a run exposes, and under which descriptor: the
 * agent's selection, the manifest's hidden tools, the space's blocks, then the approved
 * definitions.
 */

import type { Tool } from "@appstrate/mcp-transport";
import type { IntegrationSpawnSpec, UnavailableToolReason } from "@appstrate/core/sidecar-types";
import { apiUploadToolNameFor } from "@appstrate/core/integration";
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
 * organization has not approved. `null`: the tool is exposed.
 */
export function specToolExclusion(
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
 * The exposed tools of `spec` among `listed`. A `trusted` tool is the platform's own (an
 * `api_call`): exposed under `{namespace}__{name}` without sanitising. `invalid` names the
 * entries the listing rejected for their definition (`readToolListPage`): one the agent selected
 * is unavailable as `invalid_definition`, not as unlisted.
 */
export function exposeSpecTools(
  spec: IntegrationSpawnSpec,
  listed: readonly UpstreamTool[],
  opts: { trusted: boolean; invalid?: readonly string[] },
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
  const hidden = new Set(spec.hiddenTools ?? []);
  const blocked = new Set(spec.blockedTools ?? []);
  for (const name of opts.invalid ?? []) {
    // A name also listed with a usable definition was judged above; an unrestricted selection
    // names no loss.
    if (seen.has(name) || !allowlist?.has(name)) continue;
    seen.add(name);
    const exclusion = toolExclusion(name, allowlist, hidden, blocked);
    if (exclusion === "allowlist") continue;
    exposure.unavailable.push({ name, reason: exclusion ?? "invalid_definition" });
  }
  for (const name of allowlist ?? []) {
    if (!seen.has(name)) exposure.unavailable.push({ name, reason: "not_listed" });
  }
  return exposure;
}
