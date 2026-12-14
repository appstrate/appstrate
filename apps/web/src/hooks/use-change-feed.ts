// SPDX-License-Identifier: Apache-2.0

import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { parseSseFrames } from "@appstrate/core/sse";
import { createChangeFeed, setCurrentChangeFeed } from "../lib/change-feed";
import {
  isRetryableStreamStatus,
  reconnectUntilRefused,
  streamBackoff,
} from "../lib/sse-reconnect";

const CHANGES_URL = "/api/realtime/changes";

/**
 * The signed-in user's change feed, one stream for the whole app whatever the shell: it names no
 * organization or space, the server sends the changes of every organization the user belongs to.
 * fetch + ReadableStream, NOT EventSource, like the run stream (Safari's auto-reconnect); the
 * reconnection policy is the run stream's (`lib/sse-reconnect.ts`).
 */
function useChangeFeed() {
  const qc = useQueryClient();

  useEffect(() => {
    const controller = new AbortController();
    const feed = createChangeFeed(qc);
    setCurrentChangeFeed(feed);

    const backoff = streamBackoff(controller.signal);
    let everConnected = false;

    const connectOnce = async () => {
      const res = await fetch(CHANGES_URL, { credentials: "include", signal: controller.signal });
      if (!res.ok || !res.body) {
        if (!res.ok && !isRetryableStreamStatus(res.status)) return "refused" as const;
        throw new Error(`change feed unavailable (${res.status})`);
      }
      // A reconnection may have missed frames: the feed re-reads its resources.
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
          if (frames.length > 0) backoff.reset();
          for (const { event, data } of frames) if (data) feed.receive(event, data);
        }
      } finally {
        feed.disconnected();
      }
      return "ended" as const;
    };

    void reconnectUntilRefused(connectOnce, controller.signal, backoff.wait);

    return () => {
      controller.abort();
      setCurrentChangeFeed(null);
      feed.dispose();
    };
  }, [qc]);
}

/** Mounted once for a signed-in user (`routes/session.tsx`). */
export function ChangeFeed() {
  useChangeFeed();
  return null;
}
