// SPDX-License-Identifier: Apache-2.0

/**
 * Which run a tool call is made for. Several runs of one tree may share this sandbox: the platform
 * names the calling one on each `/mcp` request ({@link SIDECAR_CALLING_RUN_HEADER}) with that run's
 * own signed token, which the call journal reports under. Absent, the caller is the run the
 * sandbox was started for.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { AppstrateMcpClient } from "@appstrate/mcp-transport";

const callingRun = new AsyncLocalStorage<string | undefined>();

/** Runs `fn`, and every call it makes, for the run holding `runToken`. */
export function forCallingRun<T>(runToken: string | undefined, fn: () => T): T {
  return callingRun.run(runToken, fn);
}

/** The token of the run the current tool call is made for; `undefined`: the sandbox's own run. */
export function callingRunToken(): string | undefined {
  return callingRun.getStore();
}

export interface RunnerTurns {
  /** `client` with each `tools/call` made in its run's turn. */
  through(client: AppstrateMcpClient): AppstrateMcpClient;
  /** The run whose turn it is, or whose turn was last: an upstream request arriving now is its own. */
  current(): string | undefined;
}

/**
 * One run at a time on a runner whose upstream requests are journaled one by one: such a request
 * names no `tools/call`, so it can be attributed only while a single run has calls in flight. The
 * calls of one run stay concurrent; runs are served in arrival order. A wait ends with the call's
 * own signal.
 */
export function runnerTurns(): RunnerTurns {
  let holder: string | undefined;
  let inFlight = 0;
  let waiting: { runToken: string | undefined; start: () => void }[] = [];

  const admit = () => {
    for (let next = waiting[0]; next; next = waiting[0]) {
      if (inFlight > 0 && next.runToken !== holder) return;
      waiting.shift();
      holder = next.runToken;
      inFlight++;
      next.start();
    }
  };

  const turn = (runToken: string | undefined, signal: AbortSignal | undefined) =>
    new Promise<void>((resolve, reject) => {
      signal?.throwIfAborted();
      const abandon = () => {
        waiting = waiting.filter((other) => other !== entry);
        reject(signal!.reason);
        admit();
      };
      const entry = {
        runToken,
        start: () => {
          signal?.removeEventListener("abort", abandon);
          resolve();
        },
      };
      signal?.addEventListener("abort", abandon, { once: true });
      waiting.push(entry);
      admit();
    });

  return {
    current: () => holder,
    through: (client) => ({
      ...client,
      async callTool(args, options) {
        await turn(callingRunToken(), options?.signal);
        try {
          return await client.callTool(args, options);
        } finally {
          inFlight--;
          admit();
        }
      },
    }),
  };
}
