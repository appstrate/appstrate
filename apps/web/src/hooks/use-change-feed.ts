// SPDX-License-Identifier: Apache-2.0

import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { followSseStream } from "@appstrate/ui/sse-reconnect";
import { createChangeFeed, setCurrentChangeFeed } from "../lib/change-feed";

const CHANGES_URL = "/api/realtime/changes";

/**
 * The signed-in user's change feed, one stream for the whole app whatever the shell: it names no
 * organization or space, the server sends the changes of every organization the user belongs to.
 * Followed like every realtime stream (`followSseStream`, `@appstrate/ui/sse-reconnect`).
 */
function useChangeFeed() {
  const qc = useQueryClient();

  useEffect(() => {
    const controller = new AbortController();
    const feed = createChangeFeed(qc);
    setCurrentChangeFeed(feed);

    void followSseStream(CHANGES_URL, controller.signal, {
      // A reconnection may have missed frames: the feed re-reads its resources.
      onOpen: (reconnected) => feed.connected(reconnected),
      onFrame: ({ event, data }) => {
        if (data) feed.receive(event, data);
      },
      onClose: () => feed.disconnected(),
    });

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
