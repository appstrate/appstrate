// SPDX-License-Identifier: Apache-2.0

/** The instance's egress route for runs (`PROXY_URL`): the operator's, never a run's to choose. */

import { getEnv } from "@appstrate/env";
import { parseUpstreamProxyUrl, type UpstreamProxy } from "@appstrate/afps-shared/upstream-proxy";

/** The parsed `PROXY_URL`, null without one. The env schema already refused an invalid value. */
export function instanceUpstreamProxy(): UpstreamProxy | null {
  const parsed = parseUpstreamProxyUrl(getEnv().PROXY_URL);
  return parsed.ok ? parsed.proxy : null;
}
