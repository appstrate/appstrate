// SPDX-License-Identifier: Apache-2.0

import { declaresSizedRunner, requestsProxyNetwork } from "@appstrate/core/integration";
import { isSystemPackage } from "./system-packages.ts";

/**
 * What the platform grants an integration's runner of what its manifest asks
 * (`_meta["dev.appstrate/runner"]`): the run's size and the egress proxy network go to a system
 * package only, whatever an organization package's stored manifest declares.
 */
export function runnerGrants(
  integrationId: string,
  manifest: unknown,
): { sized: boolean; proxyNetwork: boolean } {
  if (!isSystemPackage(integrationId)) return { sized: false, proxyNetwork: false };
  return { sized: declaresSizedRunner(manifest), proxyNetwork: requestsProxyNetwork(manifest) };
}
