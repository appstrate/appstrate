// SPDX-License-Identifier: Apache-2.0

import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { parseSseFrames } from "@appstrate/core/sse";
import { createChangeFeed, setCurrentChangeFeed } from "../lib/change-feed";
import { isRetryableStreamStatus, reconnectUntilRefused } from "./use-global-run-sync";

const CHANGES_URL = "/api/realtime/changes";

/**
 * The signed-in user's change feed, one stream for the whole app whatever the shell: it names no
 * organization or space, the server sends the changes of every organization the user belongs to.
 * fetch + ReadableStream, NOT EventSource, like the run stream (Safari's auto-reconnect).
 */
function useChangeFeed() {
  const qc = useQueryClient();

  useEffect(() => {
    const controller = new AbortController();
    const feed = createChangeFeed(qc);
    setCurrentChangeFeed(feed);

    const BASE_DELAY_MS = 1000;
    const MAX_DELAY_MS = 30_000;
    let attempt = 0;
    let everConnected = false;

    const sleep = (ms: number) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        controller.signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });

    const connectOnce = async () => {
      const res = await fetch(CHANGES_URL, { credentials: "include", signal: controller.signal });
      if (!res.ok || !res.body) {
        if (!res.ok && !isRetryableStreamStatus(res.status)) return "refused" as const;
        throw new Error(`change feed unavailable (${res.status})`);
      }
      // A reconnection may have missed frames: the feed re-reads what is on screen.
      feed.connected(everConnected);
      everConnected = true;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const { frames, buffer } = parseSseFrames(decoder.decode(value, { stream: true }), buf);
          buf = buffer;
          if (frames.length > 0) attempt = 0;
          for (const { event, data } of frames) if (data) feed.receive(event, data);
        }
      } finally {
        feed.disconnected();
      }
      return "ended" as const;
    };

    void reconnectUntilRefused(connectOnce, controller.signal, () => {
      const delay =
        Math.min(BASE_DELAY_MS * 2 ** attempt, MAX_DELAY_MS) * (0.5 + Math.random() * 0.5);
      attempt++;
      return sleep(delay);
    });

    return () => {
      controller.abort();
      setCurrentChangeFeed(null);
      feed.dispose();
    };
  }, [qc]);
}

/** Mounted once for a signed-in user (`app.tsx`). */
export function ChangeFeed() {
  useChangeFeed();
  return null;
}
