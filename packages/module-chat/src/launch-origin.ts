// SPDX-License-Identifier: Apache-2.0

/**
 * The tool call a platform hop serves, for the runs it launches (`runs.origin_*`). A tool reaches
 * the platform through an MCP client or a launch client whose `fetch` it does not call itself, so
 * the call is held in the async context around it and read by `dispatchFetch` on each hop, which
 * hands it to the platform beside the request, never in it.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { LaunchOrigin } from "@appstrate/core/module";

const current = new AsyncLocalStorage<LaunchOrigin>();

/**
 * `run()` with every platform hop it makes attributed to the conversation's tool call. Without a
 * conversation (an ephemeral turn) there is no origin to record and `run()` runs as is.
 */
export function withChatToolCall<T>(
  chatSessionId: string | null | undefined,
  toolCallId: string | undefined,
  run: () => T,
): T {
  if (!chatSessionId) return run();
  return current.run({ chatSessionId, toolCallId: toolCallId ?? null }, run);
}

/** The origin of the hop being made, when a tool call is making it. */
export function currentLaunchOrigin(): LaunchOrigin | undefined {
  return current.getStore();
}
