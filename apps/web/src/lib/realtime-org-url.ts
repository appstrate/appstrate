// SPDX-License-Identifier: Apache-2.0

import { VIEW_AS_QUERY } from "@appstrate/core/permissions";

/**
 * URL of the organization stream: `run_update` and `chat_session_update` of every space the
 * session reads in `orgId`. `EventSource` cannot send headers, so the organization and a role
 * preview (`viewAs`, refused as a header by the realtime routes) travel in the query.
 */
export function realtimeOrgUrl(args: {
  orgId: string;
  channels: readonly string[];
  viewAs?: string | null | undefined;
}): string {
  const qs = new URLSearchParams({ orgId: args.orgId, channels: args.channels.join(",") });
  if (args.viewAs) qs.set(VIEW_AS_QUERY, args.viewAs);
  return `/api/realtime/org?${qs.toString()}`;
}
