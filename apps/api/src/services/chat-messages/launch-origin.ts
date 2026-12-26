// SPDX-License-Identifier: Apache-2.0

/**
 * The tool call a platform hop serves, for the runs it launches (`runs.origin_*`). A tool reaches
 * the platform through an MCP client or a launch client whose `fetch` it does not call itself, so
 * the call is held in the async context around it and read by `platformFetch` on each hop, which
 * hands it to the platform beside the request, never in it.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { LaunchOrigin } from "../../lib/internal-dispatch.ts";

const current = new AsyncLocalStorage<LaunchOrigin>();

/** `run()` with every platform hop it makes attributed to that tool call of the message `runId`. */
export function withMessageToolCall<T>(
  runId: string,
  toolCallId: string | undefined,
  run: () => T,
): T {
  return current.run({ runId, toolCallId: toolCallId ?? null }, run);
}

/** The origin of the hop being made, when a tool call is making it. */
export function currentLaunchOrigin(): LaunchOrigin | undefined {
  return current.getStore();
}
