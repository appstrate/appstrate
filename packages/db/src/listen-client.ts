// SPDX-License-Identifier: Apache-2.0

import type { Sql } from "postgres";

export interface ListenClient {
  /**
   * `onResubscribe` runs each time the LISTEN is sent again after the connection dropped:
   * Postgres queues no notification for a session that is not listening, so every one sent in
   * the gap is lost. Never called for the first subscription.
   */
  listen(
    channel: string,
    handler: (payload: string) => void,
    onResubscribe?: () => void,
  ): Promise<void>;
}

export function createListenClient(conn: Sql): ListenClient {
  return {
    listen: async (channel, handler, onResubscribe) => {
      let subscribed = false;
      // postgres.js calls `onlisten` after the first LISTEN and after each one it re-sends on reconnect.
      await conn.listen(channel, handler, () => {
        if (subscribed) onResubscribe?.();
        subscribed = true;
      });
    },
  };
}
