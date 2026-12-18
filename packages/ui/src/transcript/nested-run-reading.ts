// SPDX-License-Identifier: Apache-2.0

import type { NestedRunHost } from "./nested-run-host.ts";
import { useRunTranscript } from "./run-transcript.ts";

/**
 * A nested run's own transcript (`runId`: `null` reads nothing), and whether the run still goes:
 * its own reading's end stops it, whatever its call or its host last said.
 */
export function useNestedRunReading({
  runId,
  spaceId,
  host,
  goes,
}: {
  runId: string | null;
  spaceId: string | null;
  host: NestedRunHost | null;
  /** Something says the run goes (its host, its call, the transcript around it). */
  goes: boolean;
}) {
  const reading = useRunTranscript(host && spaceId && runId ? runId : null, {
    orgId: host?.orgId ?? "",
    spaceId: spaceId ?? "",
    viewAs: host?.viewAs ?? null,
    readPage: host?.readPage ?? noPage,
    ...(host?.onStreamRejected ? { onStreamRejected: host.onStreamRejected } : {}),
  });
  const ended = reading.complete;
  return { reading, ended, inFlight: goes && !ended };
}

async function noPage() {
  return null;
}
