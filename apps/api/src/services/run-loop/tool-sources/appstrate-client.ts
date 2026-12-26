// SPDX-License-Identifier: Apache-2.0

/**
 * How a loop of this process, a run's or a message's, reaches Appstrate's own tools: the
 * organization's MCP endpoint, re-entered in process with the loop's bearer, so that auth, roles and
 * audit are those of any client.
 */

import {
  createMcpHttpClient,
  type AppstrateMcpClient,
  type CallToolResult,
} from "@appstrate/mcp-transport";
import { untilAborted } from "@appstrate/runner-pi";
import { MCP_RESOURCE_PREFIX } from "../../../lib/audiences.ts";
import { platformFetch, withLaunchOrigin } from "../../run-launcher/platform-fetch.ts";
import { IN_PROCESS_PLATFORM_ORIGIN } from "../../run-launcher/run-transport.ts";

/** The organization's endpoint, where every space-acting tool names its `space_id`. */
export const appstrateMcpAccess = (orgId: string, authorization: string) => ({
  url: `${IN_PROCESS_PLATFORM_ORIGIN}${MCP_RESOURCE_PREFIX}/${encodeURIComponent(orgId)}`,
  headers: { Authorization: authorization, "x-org-id": orgId } as Record<string, string>,
  fetch: platformFetch,
});

/** What a connection to the endpoint is opened with. */
export type AppstrateMcpAccess = ReturnType<typeof appstrateMcpAccess>;

/**
 * A connected client of the endpoint. Pinned modern: it speaks 2026-07-28, so a failed probe
 * surfaces as itself, never hidden by a legacy fallback. `signal` cancels the connect: its
 * `server/discover` re-enters this process and can wedge.
 */
export const connectAppstrateMcp = (
  { url, headers, fetch }: AppstrateMcpAccess,
  name: "appstrate-run" | "appstrate-chat",
  signal: AbortSignal,
): Promise<AppstrateMcpClient> =>
  createMcpHttpClient(url, {
    clientInfo: { name, version: "1.0" },
    era: "modern",
    extraHeaders: headers,
    signal,
    fetch,
  });

type CallOptions = NonNullable<Parameters<AppstrateMcpClient["callTool"]>[1]>;

/** `callTool` for a loop: the result as the server sent it. */
export async function callAppstrateTool(
  loop: {
    runId: string;
    /** Rejects once the run is over: it then calls nothing, as on every run door. */
    requireInFlight: () => Promise<unknown>;
    /** Asked for after that check, so that a run that is over opens no connection either. */
    client: () => Promise<AppstrateMcpClient>;
    signal: AbortSignal;
  },
  tool: { name: string; arguments: Record<string, unknown> },
  toolCallId: string | undefined,
  // Asking for progress keeps a long call from its idle timeout, and has the platform announce how
  // the call is shown.
  { onProgress = () => {}, ...options }: Pick<CallOptions, "signal" | "meta" | "onProgress">,
): Promise<CallToolResult> {
  const signal = options.signal ? AbortSignal.any([options.signal, loop.signal]) : loop.signal;
  await untilAborted(loop.requireInFlight(), signal);
  const client = await untilAborted(loop.client(), signal);
  // A run the call launches records it as its origin.
  return withLaunchOrigin(loop.runId, toolCallId, () =>
    client.callTool(tool, { ...options, signal, onProgress }),
  );
}
