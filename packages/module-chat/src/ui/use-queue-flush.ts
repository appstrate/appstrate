// SPDX-License-Identifier: Apache-2.0

import { useEffect, useRef } from "react";
import { useAui, useAuiState } from "@assistant-ui/react";
import { flushDecision, type MessageQueue } from "./message-queue.ts";

/** Sends the queue's next message; what cannot leave with it waits for that turn's end. */
export function sendQueued(aui: ReturnType<typeof useAui>, queue: MessageQueue) {
  const next = queue.take();
  if (next) aui.thread().append(next.append ?? { content: [{ type: "text", text: next.text }] });
}

/**
 * Sends the queue when a turn ends (error included). A turn the user stopped
 * keeps its queue: the composer offers a manual send instead. Lives in `Thread`,
 * which outlives both composers (welcome and footer).
 */
export function useQueueFlush(queue: MessageQueue) {
  const aui = useAui();
  const running = useAuiState((s) => s.thread.isRunning);
  const wasRunning = useRef(false);
  useEffect(() => {
    const decision = flushDecision({
      wasRunning: wasRunning.current,
      running,
      snapshot: queue.getSnapshot(),
    });
    const ended = wasRunning.current && !running;
    wasRunning.current = running;
    if (decision === "send") sendQueued(aui, queue);
    // A Stop only holds the queue for the turn it stopped.
    else if (ended) queue.releaseStop();
  }, [running, aui, queue]);
}
