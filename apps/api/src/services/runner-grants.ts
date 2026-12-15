// SPDX-License-Identifier: Apache-2.0

import type { Env } from "@appstrate/env";
import type { IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";
import { declaresSizedRunner, requestsProxyNetwork } from "@appstrate/core/integration";
import { isSystemPackage } from "./system-packages.ts";

/** The operator's ceiling on a sandbox's network (`SANDBOX_EGRESS`). */
export type SandboxEgress = Env["SANDBOX_EGRESS"];

/**
 * What the platform grants an integration's runner of what its manifest asks
 * (`_meta["dev.appstrate/runner"]`): the run's size and a network go to a system package only,
 * whatever an organization package's stored manifest declares. The network asked for is the
 * egress proxy; under `integrations` egress the runner gets the closed network instead, a proxy
 * that refuses every destination.
 */
export function runnerGrants(
  integrationId: string,
  manifest: unknown,
  egress: SandboxEgress,
): { sized: boolean; network: IntegrationSpawnSpec["network"] } {
  if (!isSystemPackage(integrationId)) return { sized: false, network: undefined };
  return {
    sized: declaresSizedRunner(manifest),
    network: requestsProxyNetwork(manifest) ? (egress === "open" ? "proxy" : "closed") : undefined,
  };
}
