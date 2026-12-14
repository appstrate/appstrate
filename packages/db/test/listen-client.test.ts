// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, mock } from "bun:test";
import postgres from "postgres";
import { createListenClient } from "../src/listen-client.ts";

describe.skipIf(!process.env.DATABASE_URL)("createListenClient", () => {
  it("propagates the server error and sends LISTEN again after a rejection", async () => {
    // A NUL in the channel makes PostgreSQL reject LISTEN without losing the connection.
    const channel = "stale\0listen";
    const attempts: string[] = [];
    const conn = postgres(process.env.DATABASE_URL!, {
      debug: (_connection, query) => {
        if (query.startsWith("listen ")) attempts.push(query);
      },
    });
    try {
      const client = createListenClient(conn);
      for (let attempt = 0; attempt < 2; attempt++) {
        await expect(client.listen(channel, () => {})).rejects.toBeInstanceOf(
          postgres.PostgresError,
        );
      }
      expect(attempts).toEqual([`listen "${channel}"`, `listen "${channel}"`]);
      await client.listen("stale_listen_ok", () => {});
    } finally {
      await conn.end();
    }
  });
});

// postgres.js calls `onlisten` after the first LISTEN and after each re-LISTEN on reconnect; only the
// latter may have missed notifications.
type Sql = Parameters<typeof createListenClient>[0];

describe("createListenClient — onResubscribe", () => {
  it("runs on every re-LISTEN, never on the first", async () => {
    let onlisten: (() => void) | undefined;
    // postgres.js 4.x: `listen(name, fn, onlisten)` calls `onlisten` once subscribed, then again
    // from `relisten` each time a reconnect re-sends the LISTEN.
    const conn = {
      listen: async (_channel: string, _fn: (payload: string) => void, cb?: () => void) => {
        onlisten = cb;
        cb?.();
        return { state: {}, unlisten: async () => {} };
      },
    } as unknown as Sql;
    const onResubscribe = mock(() => {});

    await createListenClient(conn).listen("authz_change", () => {}, onResubscribe);
    expect(onResubscribe).not.toHaveBeenCalled();

    onlisten!();
    onlisten!();
    expect(onResubscribe).toHaveBeenCalledTimes(2);
  });

  it("needs no callback", async () => {
    const conn = {
      listen: async (_channel: string, _fn: unknown, cb?: () => void) => {
        cb?.();
        cb?.();
        return { state: {}, unlisten: async () => {} };
      },
    } as unknown as Sql;
    await createListenClient(conn).listen("run_update", () => {});
  });
});
