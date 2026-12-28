// SPDX-License-Identifier: Apache-2.0

/**
 * The platform app as a `fetch`, for the tools of a loop this process hosts. A tool reaches the
 * platform through an MCP client or a launch client whose `fetch` it does not call itself, so the
 * call a hop serves is held in the async context around it: the platform records it as the origin
 * of the runs it launches (`runs.origin_*`), handed beside the request, never in it.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { LaunchOrigin } from "../../lib/internal-dispatch.ts";
import { inProcessFetch } from "./run-transport.ts";

const current = new AsyncLocalStorage<LaunchOrigin>();

/** `call()` with every platform hop it makes attributed to that tool call of the run `runId`. */
export function withLaunchOrigin<T>(
  runId: string,
  toolCallId: string | undefined,
  call: () => T,
): T {
  return current.run({ runId, toolCallId: toolCallId ?? null }, call);
}

/** The origin of the hop being made, when a tool call is making it. */
export function currentLaunchOrigin(): LaunchOrigin | undefined {
  return current.getStore();
}

/** Routed on the path alone, whatever origin the URL names. */
export const platformFetch: typeof fetch = inProcessFetch(async (request) => {
  const origin = currentLaunchOrigin();
  // Loaded on use: the platform app reaches the services back through the OpenAPI document.
  const { dispatchInProcess } = await import("../../lib/platform-app.ts");
  return dispatchInProcess(request, { origin });
});
