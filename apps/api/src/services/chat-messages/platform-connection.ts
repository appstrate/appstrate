// SPDX-License-Identifier: Apache-2.0

/**
 * How a message reaches the platform: its own MCP endpoint and REST API, re-entered in process
 * with the author's bearer, so that auth, roles and audit are those of any client.
 */

import {
  createMcpHttpClient,
  stoppedOutcome,
  type AppstrateMcpClient,
} from "@appstrate/mcp-transport";
import { platformFetch } from "../run-launcher/platform-fetch.ts";
import { IN_PROCESS_PLATFORM_ORIGIN } from "../run-launcher/run-transport.ts";
import { logger } from "../../lib/logger.ts";
import { platformMcpSurfaceCache, type PlatformMcpSurface } from "./mcp-surface-cache.ts";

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

/** A message's connection to the platform, which its tools and its reads share. */
export interface MessageConnection extends PlatformMcpSurface {
  /** The listing is the one kept for messages: nothing is connected before {@link client}. */
  surfaceCached: boolean;
  /** The connected client, opened by the first call that needs it. */
  client(): Promise<AppstrateMcpClient>;
  /** Idempotent. */
  close(): Promise<void>;
}

/**
 * Opens the message's connection: on the listing kept under `surfaceKey`, else on the server's own,
 * then kept. Rejects when the server cannot be listed: a message without its tools would answer as
 * if they did not exist. A connection that fails later fails its call and drops the kept listing,
 * unless the message was stopped, so that the next message lists again and fails here.
 *
 * `signal` is the message's: a connection is shared by its calls, and ends with none of them.
 */
export async function openMessageConnection(
  access: PlatformMcpAccess,
  { surfaceKey, signal }: { surfaceKey?: string | undefined; signal: AbortSignal },
): Promise<MessageConnection> {
  const connect = () => connectPlatformMcp(access, signal);
  let surface = surfaceKey === undefined ? undefined : platformMcpSurfaceCache.peek(surfaceKey);
  const surfaceCached = surface !== undefined;
  let client: Promise<AppstrateMcpClient> | undefined;
  if (!surface) {
    const opened = await connect();
    try {
      const { tools } = await opened.listTools({ signal });
      surface = { tools, instructions: opened.getInstructions() };
    } catch (err) {
      await opened.close().catch(() => {});
      throw err;
    }
    client = Promise.resolve(opened);
    if (surfaceKey !== undefined) platformMcpSurfaceCache.set(surfaceKey, surface);
  }
  let closed = false;
  return {
    ...surface,
    surfaceCached,
    client() {
      if (closed) return Promise.reject(new Error("platform MCP client already closed"));
      client ??= connect().catch((err: unknown) => {
        client = undefined;
        if (surfaceKey !== undefined && !signal.aborted) {
          platformMcpSurfaceCache.invalidate(surfaceKey);
        }
        throw err;
      });
      return client;
    },
    async close() {
      if (closed) return;
      closed = true;
      // A connect still in flight is waited out, then closed: nothing else would.
      const open = await client?.catch(() => undefined);
      await open
        ?.close()
        .catch((err) => logger.warn("chat platform MCP close failed", { err: String(err) }));
    },
  };
}

/** Opens a connection of the person's own, which its reader closes. */
export interface OpenCaller {
  (signal: AbortSignal): Promise<AppstrateMcpClient>;
  /** Aborted once nobody waits for what is read over it: the message it was for is refused. */
  stop?: AbortSignal;
}

/**
 * Deadline of a read over the person's own connection, connection included: it happens before
 * anything a stop reaches. Past it the pending reads fail on the signal: a message goes on with
 * what it could not read left out, an agent launch is refused.
 */
const CALLER_READ_TIMEOUT_MS = 10_000;

/**
 * `use` over a connection opened by `openCaller` under {@link CALLER_READ_TIMEOUT_MS}, always
 * closed after. A failed connect rethrows, or answers `unreachable(err, signal)` when given.
 * The opener's `stop` ends it sooner.
 */
export async function withCallerClient<T>(
  openCaller: OpenCaller,
  use: (client: AppstrateMcpClient, signal: AbortSignal) => Promise<T>,
  unreachable?: (err: unknown, signal: AbortSignal) => T,
): Promise<T> {
  const deadline = AbortSignal.timeout(CALLER_READ_TIMEOUT_MS);
  const signal = openCaller.stop ? AbortSignal.any([deadline, openCaller.stop]) : deadline;
  let client: AppstrateMcpClient;
  try {
    client = await openCaller(signal);
  } catch (err) {
    if (!unreachable) throw err;
    return unreachable(err, signal);
  }
  try {
    return await use(client, signal);
  } finally {
    await client.close().catch(() => {});
  }
}

/** Logs a failed read, unless it was stopped (`signal`): nobody waits for it any more. */
export function warnReadFailed(
  signal: AbortSignal,
  message: string,
  data: Record<string, unknown>,
): void {
  if (stoppedOutcome(signal) !== "cancelled") logger.warn(message, data);
}
