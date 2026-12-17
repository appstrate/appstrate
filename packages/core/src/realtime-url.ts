// SPDX-License-Identifier: Apache-2.0

import { VIEW_AS_QUERY } from "./permissions.ts";

/**
 * URL of a space's realtime SSE stream (`/api/realtime/runs`), or one run's
 * (`/api/realtime/runs/:id`) when `runId` is given.
 *
 * `EventSource` cannot send headers, so the scope (`orgId`, `spaceId`) and a
 * role preview (`viewAs`, which the realtime routes refuse as a header) travel
 * in the query. `channels` narrows what the stream carries to the events the
 * caller reads — an undeclared stream also delivers every other channel the
 * caller may see; `verbose` keeps `run_log.data` in the payload.
 */
export function realtimeRunsUrl(args: {
  orgId: string;
  spaceId: string;
  runId?: string;
  channels?: readonly string[];
  verbose?: boolean;
  viewAs?: string | null | undefined;
}): string {
  const qs = new URLSearchParams({ orgId: args.orgId, spaceId: args.spaceId });
  if (args.verbose) qs.set("verbose", "true");
  if (args.channels?.length) qs.set("channels", args.channels.join(","));
  if (args.viewAs) qs.set(VIEW_AS_QUERY, args.viewAs);
  const path = args.runId ? `/${encodeURIComponent(args.runId)}` : "";
  return `/api/realtime/runs${path}?${qs.toString()}`;
}

/**
 * URL of an organization's realtime SSE stream (`/api/orgs/{orgId}/realtime`): the `run_update`
 * and `chat_session_update` frames of every space of the organization the caller reads. Session
 * cookie only; a role preview travels in the query, as on the space streams.
 */
export function realtimeOrgUrl(args: {
  orgId: string;
  channels?: readonly string[];
  viewAs?: string | null | undefined;
}): string {
  const qs = new URLSearchParams();
  if (args.channels?.length) qs.set("channels", args.channels.join(","));
  if (args.viewAs) qs.set(VIEW_AS_QUERY, args.viewAs);
  const query = qs.toString();
  return `/api/orgs/${encodeURIComponent(args.orgId)}/realtime${query ? `?${query}` : ""}`;
}
