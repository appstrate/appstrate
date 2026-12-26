// SPDX-License-Identifier: Apache-2.0

/**
 * A loop this process hosts, an agent run's or a chat message's: named as hosted here
 * (`run-tracker.ts`) and vouched for by its heartbeat (`run-heartbeat.ts`) until it is released.
 */

import { startRunHeartbeat } from "../run-heartbeat.ts";
import { registerHostedRun } from "../run-tracker.ts";

export interface HostedRun {
  /** Start vouching for the run. Idempotent. */
  beat(): void;
  /** Stop vouching for it. Resolves once no heartbeat is being written; never rejects. */
  quiet(): Promise<void>;
  /** The loop holds nothing any more: what waits for its release goes on. Idempotent. */
  release(): void;
}

/** What starts a pump: `startRunHeartbeat`, or a test's own. */
export type StartHeartbeat = (runId: string) => { stop(): Promise<void> | void };

export function hostRun(
  runId: string,
  startHeartbeat: StartHeartbeat = startRunHeartbeat,
): HostedRun {
  const unregister = registerHostedRun(runId);
  let heartbeat: ReturnType<StartHeartbeat> | undefined;
  return {
    beat: () => void (heartbeat ??= startHeartbeat(runId)),
    quiet: async () => heartbeat?.stop(),
    release: () => {
      void heartbeat?.stop();
      unregister();
    },
  };
}
