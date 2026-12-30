// SPDX-License-Identifier: Apache-2.0

/**
 * The open conversation's server row (`generating`, `updatedAt`, `unread`), which drives the
 * history self-heal and the mark-read: a conversation opens in place whatever the list's filter,
 * so a row the filtered list lacks comes from the conversation itself.
 */

import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useActiveSession, useActiveSessionRead } from "../src/ui/use-sessions.ts";
import {
  sessionQueryKey,
  sessionsQueryKey,
  type ListedConversation,
  type SessionHistory,
  type SessionsCache,
  type SessionSummary,
} from "../src/ui/sessions.ts";
import { transportOf } from "./fake-request.ts";
import { agentConversationRow, sessionRow } from "./test-host.ts";

const row = sessionRow({
  generating: false,
  unread: true,
  updatedAt: "2026-11-16T10:00:00.000Z",
  spaceId: "spc_b",
  space_ids: ["spc_b"],
});
const detail: SessionHistory = {
  ...row,
  skills: { skillDiscovery: true, pins: [] },
  head_turn_id: null,
  versions: [],
  createdAt: "",
  usage: { input_tokens: 0, output_tokens: 0 },
  cost: null,
  cost_pricing_status: null,
};
const list = (rows: ListedConversation[]): SessionsCache => ({
  pages: [{ data: rows, hasMore: false }],
  pageParams: [undefined],
});

// The list is filtered to spc_a.
const transport = transportOf(() => ({}), "spc_a");

function activeRow(qc: QueryClient, persisted = true): SessionSummary | undefined {
  let seen: SessionSummary | undefined;
  function Harness() {
    seen = useActiveSession(transport, "chs_1", persisted);
    return null;
  }
  renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <Harness />
    </QueryClientProvider>,
  );
  return seen;
}

describe("the open conversation's server row", () => {
  it("is the conversation itself when the filtered list lacks it", () => {
    const qc = new QueryClient();
    qc.setQueryData(sessionsQueryKey("org_1", "spc_a"), list([]));
    qc.setQueryData(sessionQueryKey("org_1", "chs_1"), detail);
    expect(activeRow(qc)).toMatchObject({
      generating: false,
      active_runs: 0,
      model_id: null,
      generation: null,
      unread: true,
      updatedAt: row.updatedAt,
    });
  });

  it("is the list's row when the list holds it (fresher during a local turn)", () => {
    const qc = new QueryClient();
    qc.setQueryData(sessionsQueryKey("org_1", "spc_a"), list([{ ...row, generating: true }]));
    qc.setQueryData(sessionQueryKey("org_1", "chs_1"), detail);
    expect(activeRow(qc)?.generating).toBe(true);
  });

  it("is the list's row alone for a conversation not created yet", () => {
    const qc = new QueryClient();
    qc.setQueryData(sessionQueryKey("org_1", "chs_1"), detail);
    expect(activeRow(qc, false)).toBeUndefined();
  });
});

/** The read's outcome for the open conversation `chs_1`, missing from the filtered list. */
function activeRead(qc: QueryClient): ReturnType<typeof useActiveSessionRead> | undefined {
  let seen: ReturnType<typeof useActiveSessionRead> | undefined;
  function Harness() {
    seen = useActiveSessionRead(transport, "chs_1", true);
    return null;
  }
  renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <Harness />
    </QueryClientProvider>,
  );
  return seen;
}

describe("the open conversation's read outcome", () => {
  it("is `null` once the server answered 404 (`loadHistory` resolves `null`)", () => {
    const qc = new QueryClient();
    qc.setQueryData(sessionsQueryKey("org_1", "spc_a"), list([]));
    qc.setQueryData(sessionQueryKey("org_1", "chs_1"), null);
    expect(activeRead(qc)).toEqual({ session: null, error: null });
  });

  it("is unknown with the read's own error when the read failed otherwise", () => {
    // The failure as the observer holds it once settled: a static render never refetches it.
    const qc = new QueryClient({ defaultOptions: { queries: { retryOnMount: false } } });
    qc.setQueryData(sessionsQueryKey("org_1", "spc_a"), list([]));
    const failure = new Error("API Error: 500");
    qc.getQueryCache()
      .build(qc, { queryKey: sessionQueryKey("org_1", "chs_1") })
      .setState({ status: "error", error: failure, fetchStatus: "idle" });
    const read = activeRead(qc);
    expect(read?.session).toBeUndefined();
    expect(read?.error).toBe(failure);
  });

  it("is of either kind: one with an agent is no conversation of the assistant's", () => {
    const withAgent = agentConversationRow({ id: "chs_1" });
    for (const listed of [true, false]) {
      const qc = new QueryClient();
      qc.setQueryData(sessionsQueryKey("org_1", "spc_a"), list(listed ? [withAgent] : []));
      qc.setQueryData(sessionQueryKey("org_1", "chs_1"), withAgent);
      expect(activeRead(qc)).toEqual({ session: withAgent, error: null });
      expect(activeRow(qc)).toBeUndefined();
    }
  });
});
