// SPDX-License-Identifier: Apache-2.0

/**
 * A run's transcript opens on its system instructions and the message that launched it
 * (`@appstrate/core/transcript`): every step recorded before the runner's first `user` message
 * (the launch's warnings, the runtime-ready mark) is held and stored right after it, in the
 * order it came. The platform keeps the same order for the runs it executes.
 */

import type { EventSink } from "@appstrate/afps-runtime/interfaces";
import type { RunEvent } from "@appstrate/afps-runtime/types";
import { TRANSCRIPT_ENTRY_EVENT } from "@appstrate/afps-runtime/events";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";

function entryOf(event: RunEvent): TranscriptEntryBody | null {
  return event.type === TRANSCRIPT_ENTRY_EVENT ? (event.entry as TranscriptEntryBody) : null;
}

export interface LaunchOrderedSink extends EventSink {
  /**
   * Hands over the steps still held. For a run that ends before its user message (a cancel, a
   * setup failure) and is closed without this sink's `finalize`.
   */
  flush(): Promise<void>;
}

export function launchOrderedSink(inner: EventSink): LaunchOrderedSink {
  let held: RunEvent[] | null = [];
  // Settles once the held steps are handed over: every later event waits for it, so none
  // overtakes them. A failed hand-over does not block the events after it.
  let handedOver: Promise<unknown> = Promise.resolve();
  const handOver = (first: RunEvent | null): Promise<void> => {
    const steps = held ?? [];
    held = null;
    const done = (async () => {
      if (first) await inner.handle(first);
      for (const step of steps) await inner.handle(step);
    })();
    handedOver = done.catch(() => {});
    return done;
  };
  const flush = async (): Promise<void> => {
    if (held) return handOver(null);
    await handedOver;
  };
  return {
    async handle(event) {
      const entry = entryOf(event);
      if (held && entry?.kind === "step") {
        held.push(event);
        return;
      }
      if (held && entry?.kind === "message" && entry.role === "user") return handOver(event);
      await handedOver;
      await inner.handle(event);
    },
    async finalize(result) {
      await flush();
      await inner.finalize(result);
    },
    flush,
  };
}
