// SPDX-License-Identifier: Apache-2.0

/** Which key changes keep a run list's rows on screen while the next key loads. */

import { describe, it, expect } from "bun:test";
import { ACROSS_SPACES, paginatedRunsKeys } from "../../lib/query-keys.ts";
import { keepsRunRows } from "../use-paginated-runs.ts";

type Filters = Parameters<typeof paginatedRunsKeys.list>[2];

const key = (filters: Partial<Filters> = {}) =>
  paginatedRunsKeys.list("org_1", "spc_1", { endpoint: "/runs", limit: 25, ...filters });

describe("keepsRunRows", () => {
  it("keeps the rows while the search changes, so typing never flashes a skeleton", () => {
    expect(keepsRunRows(key({ search: "rap" }), key({ search: "rapport" }))).toBe(true);
  });

  it("drops the rows when any other filter is set, changed or cleared", () => {
    const changes: Record<
      Exclude<keyof Filters, "search">,
      [Partial<Filters>, Partial<Filters>]
    > = {
      endpoint: [{ endpoint: "/agents/a/runs" }, { endpoint: "/agents/b/runs" }],
      limit: [{ limit: 1 }, { limit: 15 }],
      user: [{ user: "me" }, { user: "you" }],
      kind: [{ kind: "inline" }, { kind: "package" }],
      status: [{ status: "failed" }, { status: "failed,timeout" }],
      unread: [{ unread: true }, { unread: false }],
      awaitingAnswer: [{ awaitingAnswer: true }, { awaitingAnswer: undefined, limit: 1 }],
      messages: [{ messages: true }, { messages: false }],
      period: [{ period: "7d" }, { period: "24h" }],
      spaceKind: [{ spaceKind: "team" }, { spaceIds: "spc_a" }],
      spaceIds: [{ spaceIds: "spc_a" }, { spaceIds: "spc_a,spc_b" }],
      level: [{ level: "root" }, { level: "sub" }],
      inConversation: [{ inConversation: true }, { inConversation: false }],
      fold: [{ fold: "conversation" }, { fold: undefined, limit: 1 }],
      fields: [{ fields: "status" }, { fields: "status,cost" }],
    };
    for (const [filter, [one, other]] of Object.entries(changes)) {
      const kept = {
        set: keepsRunRows(key(), key(one)),
        changed: keepsRunRows(key(one), key(other)),
        cleared: keepsRunRows(key(one), key()),
      };
      expect({ filter, ...kept }).toEqual({ filter, set: false, changed: false, cleared: false });
    }
  });

  it("keeps the rows while searching within a filter", () => {
    const within = (search: string) => key({ spaceKind: "team", search });
    expect(keepsRunRows(within("r"), within("ra"))).toBe(true);
  });

  it("treats a list across spaces like any list: searching keeps, entering or leaving it drops", () => {
    const across = (search = "") =>
      paginatedRunsKeys.list("org_1", ACROSS_SPACES, { endpoint: "/runs", search, limit: 20 });
    expect(keepsRunRows(across(), across("rap"))).toBe(true);
    expect(keepsRunRows(key(), across())).toBe(false);
    expect(keepsRunRows(across(), key())).toBe(false);
  });
});
