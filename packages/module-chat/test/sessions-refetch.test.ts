// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { sessionsRefetchInterval } from "../src/ui/use-sessions.ts";
import type { SessionSummary } from "../src/ui/sessions.ts";

const row = (id: string, generating: boolean): SessionSummary => ({
  id,
  title: null,
  generating,
  active_runs: 0,
  model_id: null,
  generation: null,
  unread: false,
  updatedAt: "2026-09-02T10:00:00.000Z",
  spaceId: null,
  restricted: false,
  space_ids: [],
});

/** Rows split over two loaded pages, so a generating row on page 2 counts too. */
const query = (rows: SessionSummary[] | undefined) => ({
  state: {
    data: rows && {
      pages: [
        { data: rows.slice(0, 1), hasMore: true },
        { data: rows.slice(1), hasMore: false },
      ],
      pageParams: [undefined, rows[0]?.id],
    },
  },
});

describe("sessionsRefetchInterval", () => {
  it("uses the generating backstop while any row is generating", () => {
    expect(sessionsRefetchInterval(query([row("a", false), row("b", true)]))).toBe(10_000);
  });

  it("uses the slow safety net when every row is idle", () => {
    expect(sessionsRefetchInterval(query([row("a", false), row("b", false)]))).toBe(60_000);
  });

  it("uses the slow safety net before any data has landed", () => {
    expect(sessionsRefetchInterval(query(undefined))).toBe(60_000);
    expect(sessionsRefetchInterval(query([]))).toBe(60_000);
  });
});
