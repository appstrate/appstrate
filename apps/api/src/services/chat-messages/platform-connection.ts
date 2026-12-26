// SPDX-License-Identifier: Apache-2.0

/**
 * How a message reaches the platform: its own MCP endpoint and REST API, re-entered in process
 * with the author's bearer, so that auth, roles and audit are those of any client.
 */

import { createMcpHttpClient, type AppstrateMcpClient } from "@appstrate/mcp-transport";
import { platformFetch } from "../run-launcher/platform-fetch.ts";
import { IN_PROCESS_PLATFORM_ORIGIN } from "../run-launcher/run-transport.ts";

/**
 * URL of the organization's MCP endpoint, where every space-acting tool names its `space_id`.
 * `renders_cards` tells the server this client renders connect offers and run cards itself and is
 * told when a run it launched ends, so its instructions say so; the tools are any client's.
 */
export function platformMcpUrl(orgId: string): string {
  return `${IN_PROCESS_PLATFORM_ORIGIN}/api/mcp/o/${encodeURIComponent(orgId)}?renders_cards=true`;
}

/** What a connection to the platform's MCP server is opened with. */
export interface PlatformMcpAccess {
  url: string;
  headers: Record<string, string>;
  fetch: typeof fetch;
}

/** The access of the person `authorization` stands for (`openConversationBearer`), in `orgId`. */
export function platformMcpAccess(orgId: string, authorization: string): PlatformMcpAccess {
  return {
    url: platformMcpUrl(orgId),
    headers: { Authorization: authorization, "x-org-id": orgId },
    fetch: platformFetch,
  };
}

/**
 * A connected client of the platform MCP server. Pinned modern: the endpoint speaks 2026-07-28, so
 * a failed probe surfaces as itself, never hidden by a legacy fallback. `signal` cancels the
 * connect: its `server/discover` re-enters this process and can wedge.
 */
export function connectPlatformMcp(
  { url, headers, fetch }: PlatformMcpAccess,
  signal: AbortSignal,
): Promise<AppstrateMcpClient> {
  return createMcpHttpClient(url, {
    clientInfo: { name: "appstrate-chat", version: "1.0" },
    era: "modern",
    extraHeaders: headers,
    signal,
    fetch,
  });
}

/** Opens a connection of the person's own, which its reader closes. */
export type OpenCaller = (signal: AbortSignal) => Promise<AppstrateMcpClient>;

/**
 * Deadline of a read over the person's own connection, connection included: it happens before
 * anything a stop reaches. Past it the pending reads fail on the signal: a message goes on with
 * what it could not read left out, an agent launch is refused.
 */
const CALLER_READ_TIMEOUT_MS = 10_000;

/**
 * `use` over a connection opened by `openCaller` under {@link CALLER_READ_TIMEOUT_MS}, always
 * closed after. A failed connect rethrows, or answers `unreachable(err)` when given.
 */
export async function withCallerClient<T>(
  openCaller: OpenCaller,
  use: (client: AppstrateMcpClient, signal: AbortSignal) => Promise<T>,
  unreachable?: (err: unknown) => T,
): Promise<T> {
  const signal = AbortSignal.timeout(CALLER_READ_TIMEOUT_MS);
  let client: AppstrateMcpClient;
  try {
    client = await openCaller(signal);
  } catch (err) {
    if (!unreachable) throw err;
    return unreachable(err);
  }
  try {
    return await use(client, signal);
  } finally {
    await client.close().catch(() => {});
  }
}
