// SPDX-License-Identifier: Apache-2.0

import { useEffect, useRef } from "react";
import { useAui, useAuiState } from "@assistant-ui/react";
import type { MessageQueue } from "./message-queue.ts";

/** Sends the queue's next message; what cannot leave with it waits for that turn's end. */
export function sendQueued(aui: ReturnType<typeof useAui>, queue: MessageQueue) {
  const next = queue.take();
  if (next) aui.thread().append(next.append ?? { content: [{ type: "text", text: next.text }] });
}

/**
 * Sends the queue when a turn ends, an error included: its person asked for the messages. Held, it
 * stays: the composer offers a manual send instead. Lives in `Thread`, which outlives both composers
 * (welcome and footer).
 */
export function useQueueFlush(queue: MessageQueue) {
  const aui = useAui();
  const running = useAuiState((s) => s.thread.isRunning);
  const wasRunning = useRef(false);
  useEffect(() => {
    const ended = wasRunning.current && !running;
    wasRunning.current = running;
    if (!ended) return;
    if (queue.getSnapshot().held) queue.release();
    else sendQueued(aui, queue);
  }, [running, aui, queue]);
}
