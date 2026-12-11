// SPDX-License-Identifier: Apache-2.0

/**
 * The tool names the sidecar's host exposes for a run's spawn specs, computed by the real
 * `McpHost`, for a parity test against the names a run hosted in the API process exposes.
 *
 * What is compared: the namespace each spec gets (normalisation, the `_2` suffix of an id that
 * normalises like an earlier one, one namespace per integration whatever its connections) and
 * the tool names under it, as `McpHost` allocates them. The platform's tools are listed from
 * their one source, `buildRunTools`, which the sidecar reaches through the run MCP endpoint and
 * the in-process source calls directly; a remote server's listing is the test's fake server's.
 *
 * What is not, deliberately:
 * - The registration loop is restated, not called: each spec in plan order, a remote server
 *   first, then its `api_call` tools into the namespace the server got; a spec with no server,
 *   its `api_call` tools on their own (`integrations-boot.ts`, `attachApiCall`). Calling the
 *   real loop (`bootIntegrations`, exported) would need the platform it reads credentials from
 *   served over HTTP, a minted run token, the sidecar's `api_call` deps
 *   (`buildSidecarRuntimeDeps`) and the hermetic runtime adapter: no export missing, a served
 *   app and a credential round-trip more.
 * - `api_upload` companions: not served in-process until the sandbox phase.
 * - The native-tool allowlist the sidecar derives (`nativeToolAllowlist`, not exported: the
 *   spec's allowlist without the synthetic `api_call` names). The spec's own allowlist is applied
 *   instead; a native server never lists those names, so the exposed names are the same and only
 *   the `not_listed` report could differ. The hidden tools are the sidecar's own
 *   (`hiddenToolsForNativeUpstream`).
 * - A spec failing its preparation: in the sidecar it never registers, so it takes no slot,
 *   while the in-process path allocates every spec up front. The `_2` suffix can differ on that
 *   degraded path only, never when every spec starts.
 */

import type { IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";
import {
  createInProcessPair,
  wrapClient,
  type AppstrateToolDefinition,
} from "@appstrate/mcp-transport";
import { hiddenToolsForNativeUpstream } from "../../../../runtime-pi/sidecar/integrations-boot.ts";
import { McpHost } from "../../../../runtime-pi/sidecar/mcp-host.ts";
import { buildRunTools, type RunToolsRun } from "../../src/services/run-tools-mcp.ts";

const named = (name: string): AppstrateToolDefinition => ({
  descriptor: { name, inputSchema: { type: "object" } },
  handler: async () => ({ content: [] }),
});

async function upstream(tools: AppstrateToolDefinition[]) {
  const pair = await createInProcessPair(tools);
  return wrapClient(pair.client, { close: () => pair.close() });
}

/** The run the platform's tools are bound to for their descriptors only: no handler is called. */
const LISTING_ONLY_RUN: RunToolsRun = {
  id: "",
  orgId: "",
  spaceId: "",
  packageId: "",
  userId: null,
  endUserId: null,
};

/**
 * Sorted exposed names for `specs`, given the tool names each remote server lists (by integration
 * id); the platform's server is listed from `buildRunTools`, whatever `remoteListings` says of it.
 */
export async function sidecarToolNames(
  specs: readonly IntegrationSpawnSpec[],
  remoteListings: Readonly<Record<string, readonly string[]>>,
): Promise<string[]> {
  const host = new McpHost();
  try {
    for (const spec of specs) {
      const connection = spec.connection;
      let namespace: string | undefined;
      if (spec.sourceKind === "remote") {
        const hidden = hiddenToolsForNativeUpstream(spec);
        const listed = spec.manifest.server?.platformEndpoint
          ? buildRunTools(LISTING_ONLY_RUN)
          : (remoteListings[spec.integrationId] ?? []).map(named);
        ({ namespace } = await host.register({
          integrationId: spec.integrationId,
          namespace: spec.namespace,
          client: await upstream(listed),
          ...(connection ? { connection } : {}),
          ...(spec.toolAllowlist ? { allowedTools: spec.toolAllowlist } : {}),
          ...(hidden ? { hiddenTools: hidden } : {}),
          ...(spec.blockedTools ? { blockedTools: spec.blockedTools } : {}),
        }));
      }
      for (const apiCall of spec.apiCalls ?? []) {
        const registered = await host.register({
          integrationId: spec.integrationId,
          namespace: spec.namespace,
          client: await upstream([named(apiCall.toolName)]),
          ...(connection ? { connection } : {}),
          trusted: true,
          ...(namespace ? { intoNamespace: namespace } : {}),
        });
        namespace ??= registered.namespace;
      }
    }
    return host
      .buildTools()
      .map((t) => t.descriptor.name)
      .sort();
  } finally {
    await host.dispose();
  }
}
