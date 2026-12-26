// SPDX-License-Identifier: Apache-2.0

/** How a message, or what is read for one, connects to Appstrate's own MCP endpoint. */

import type { AppstrateMcpClient } from "@appstrate/mcp-transport";
import {
  appstrateMcpAccess,
  connectAppstrateMcp,
  type AppstrateMcpAccess,
} from "../run-loop/tool-sources/appstrate-client.ts";

/**
 * The access of the person `authorization` stands for (`openConversationBearer`), in `orgId`.
 * `renders_cards` tells the server this client renders connect offers and run cards itself and is
 * told when a run it launched ends, so its instructions say so; the tools are any client's.
 */
export function platformMcpAccess(orgId: string, authorization: string): AppstrateMcpAccess {
  const access = appstrateMcpAccess(orgId, authorization);
  return { ...access, url: `${access.url}?renders_cards=true` };
}

export const connectPlatformMcp = (access: AppstrateMcpAccess, signal: AbortSignal) =>
  connectAppstrateMcp(access, "appstrate-chat", signal);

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
