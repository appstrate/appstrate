// SPDX-License-Identifier: Apache-2.0

/**
 * How a run's integration tool calls are presented in its transcript: the same `ToolPresentation`
 * the Appstrate MCP server stamps on `call_integration_tool`, built from the same subject.
 */

import { readToolIntegration } from "@appstrate/mcp-transport";
import type { ToolPresentation } from "@appstrate/core/mcp-presentation";
import type { ToolSource, ToolSourceDefinition } from "@appstrate/runner-pi";
import {
  integrationIdentity,
  integrationSubject,
  type IntegrationIdentity,
} from "../../tool-presentation.ts";
import {
  readIntegrationManifestForRun,
  type ResolvedIntegrationVersion,
} from "../../integration-service.ts";

/** The identity of each integration of `ids`; one whose manifest cannot be read is left out. */
export async function readIntegrationIdentities(
  ids: Iterable<string>,
  versions: Record<string, ResolvedIntegrationVersion> | null | undefined,
): Promise<Map<string, IntegrationIdentity>> {
  const read = await Promise.all(
    [...new Set(ids)].map(async (id) => {
      const manifest = await readIntegrationManifestForRun(id, versions?.[id] ?? null).catch(
        () => null,
      );
      return manifest?.ok ? ([id, integrationIdentity(id, manifest.manifest)] as const) : null;
    }),
  );
  return new Map(read.filter((entry) => entry !== null));
}

/**
 * `source` presenting its calls: an `api_call` source as a proxied request (its method), any
 * other as the remote tool it calls (its title there, else its name there).
 */
export function presentedSource(
  source: ToolSource,
  kind: "api_call" | "remote_tool",
  identity: IntegrationIdentity | undefined,
): ToolSource {
  const subject = integrationSubject(source.integrationId, identity);
  if (kind === "api_call") {
    source.present = (_name, args): ToolPresentation => {
      const method = typeof args.method === "string" && args.method ? args.method : undefined;
      return {
        call: "proxied_request",
        ...(method ? { method: method.toUpperCase() } : {}),
        subject,
      };
    };
    return source;
  }
  let definitions: readonly ToolSourceDefinition[] = source.announced;
  source.ready.then(
    (real) => (definitions = real),
    () => {},
  );
  source.present = (name): ToolPresentation => {
    const descriptor = definitions.find((d) => d.descriptor.name === name)?.descriptor;
    const upstream = descriptor ? readToolIntegration(descriptor) : undefined;
    return { call: "remote_tool", title: upstream?.title || upstream?.tool || name, subject };
  };
  return source;
}
