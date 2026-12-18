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

export function launchOrderedSink(inner: EventSink): EventSink {
  let held: RunEvent[] | null = [];
  /** Hands over the steps still held, in order, once. */
  const flushHeld = async (): Promise<void> => {
    const steps = held;
    held = null;
    for (const step of steps ?? []) await inner.handle(step);
  };
  return {
    async handle(event) {
      const entry = entryOf(event);
      if (held && entry?.kind === "step") {
        held.push(event);
        return;
      }
      await inner.handle(event);
      if (held && entry?.kind === "message" && entry.role === "user") await flushHeld();
    },
    async finalize(result) {
      await flushHeld();
      await inner.finalize(result);
    },
  };
}
