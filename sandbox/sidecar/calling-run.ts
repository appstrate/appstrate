// SPDX-License-Identifier: Apache-2.0

/**
 * Which run of those sharing this sandbox a tool call is made for, by its signed token
 * (`SIDECAR_CALLING_RUN_HEADER`). `undefined`: the run the sandbox was started for.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { AppstrateMcpClient } from "@appstrate/mcp-transport";

const callingRun = new AsyncLocalStorage<string | undefined>();

export function forCallingRun<T>(runToken: string | undefined, fn: () => T): T {
  return callingRun.run(runToken, fn);
}

export function callingRunToken(): string | undefined {
  return callingRun.getStore();
}

const endedRuns = new Set<string>();

export function callingRunEnded(runToken: string): void {
  endedRuns.add(runToken);
}

export interface RunnerTurns {
  through(client: AppstrateMcpClient): AppstrateMcpClient;
  /** Whom an upstream request arriving now is for: the last run served, unless it ended since. */
  current(): string | undefined;
}

/**
 * One run at a time, in arrival order, on a runner whose upstream requests are journaled one by
 * one: such a request names no `tools/call`, so only a run alone in flight can be told its own.
 * A cancelled call ends its turn at once: a request its server still sends counts for the next run.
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

  const inTurn = async <T>(signal: AbortSignal | undefined, call: () => Promise<T>): Promise<T> => {
    await turn(callingRunToken(), signal);
    try {
      return await call();
    } finally {
      inFlight--;
      admit();
    }
  };

  return {
    current: () =>
      inFlight === 0 && holder !== undefined && endedRuns.has(holder) ? undefined : holder,
    through: (client) => ({
      ...client,
      callTool: (args, options) => inTurn(options?.signal, () => client.callTool(args, options)),
      readResource: (args, options) =>
        inTurn(options?.signal, () => client.readResource(args, options)),
    }),
  };
}
