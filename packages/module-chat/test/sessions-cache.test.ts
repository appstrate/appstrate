// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { QueryClient, skipToken } from "@tanstack/react-query";
import {
  dropSessionFromLists,
  sessionQuery,
  sessionQueryKey,
  sessionsQueryKey,
  SESSIONS_QUERY_KEY,
  startTurnRow,
  sessionsSearchQueryKey,
  flattenSessions,
  patchSession,
  patchSessionsCache,
  type SessionHistory,
  type SessionsCache,
  type SessionSummary,
} from "../src/ui/sessions.ts";
import { NO_MODEL_CHOICE } from "../src/ui/model-choice.ts";
import { requestAnswering, transportOver } from "./fake-request.ts";

const row = (id: string): SessionSummary => ({
  id,
  title: null,
  generating: false,
  active_runs: 0,
  model_id: null,
  generation: null,
  unread: false,
  updatedAt: "2026-09-02T10:00:00.000Z",
  spaceId: "spc_a",
  restricted: false,
  space_ids: ["spc_a"],
});

const twoPages = (): SessionsCache => ({
  pages: [
    { data: [row("a"), row("b")], hasMore: true },
    { data: [row("c")], hasMore: false },
  ],
  pageParams: [undefined, "b"],
});

describe("session-list cache", () => {
  it("flattens every loaded page, dropping a row the walk served twice", () => {
    const cache = twoPages();
    cache.pages[1]!.data.unshift(row("a"));
    expect(flattenSessions(cache).map((s) => s.id)).toEqual(["a", "b", "c"]);
  });

  it("patches rows on every page and tells the head page apart", () => {
    const next = patchSessionsCache(twoPages(), (rows, first) =>
      first ? rows : rows.filter((s) => s.id !== "c"),
    );
    expect(next!.pages.map((p) => p.data.map((s) => s.id))).toEqual([["a", "b"], []]);
    expect(next!.pageParams).toEqual([undefined, "b"]);
  });

  it("writes a conversation read in its detail and in every list, whatever the filter", () => {
    const client = new QueryClient();
    const unread = (id: string) => ({ ...row(id), unread: true });
    const lists = [
      sessionsQueryKey("org_1", null),
      sessionsQueryKey("org_1", "spc_a"),
      sessionsSearchQueryKey("org_1", null, "x"),
    ];
    for (const key of lists)
      client.setQueryData<SessionsCache>(key, {
        pages: [{ data: [unread("a"), unread("b")], hasMore: false }],
        pageParams: [undefined],
      });
    client.setQueryData(sessionQueryKey("org_1", "a"), unread("a"));
    patchSession(client, "org_1", "a", (session) => ({ ...session, unread: false }));
    for (const key of lists)
      expect(
        flattenSessions(client.getQueryData<SessionsCache>(key)!).map((s) => s.unread),
      ).toEqual([false, true]);
    expect(client.getQueryData<SessionSummary>(sessionQueryKey("org_1", "a"))!.unread).toBe(false);
    client.clear();
  });

  it("leaves an absent cache absent unless seeded", () => {
    expect(patchSessionsCache(undefined, (rows) => rows)).toBeUndefined();
    const seeded = patchSessionsCache(undefined, (rows) => rows, row("new"));
    expect(flattenSessions(seeded!).map((s) => s.id)).toEqual(["new"]);
  });
});

describe("a deleted conversation", () => {
  const ids = (cache: SessionsCache | undefined) =>
    cache?.pages.flatMap((p) => p.data.map((s) => s.id));

  it("leaves every cached list: each space filter, the overview and a title search", async () => {
    const queryClient = new QueryClient();
    const keys = [
      sessionsQueryKey("org_1", "spc_a"),
      sessionsQueryKey("org_1", "spc_b"),
      sessionsQueryKey("org_1", null),
      sessionsSearchQueryKey("org_1", null, "plan"),
    ];
    for (const key of keys) queryClient.setQueryData(key, twoPages());
    const otherOrg = sessionsQueryKey("org_2", null);
    queryClient.setQueryData(otherOrg, twoPages());

    await dropSessionFromLists(queryClient, "org_1", "b");

    for (const key of keys) {
      expect(ids(queryClient.getQueryData<SessionsCache>(key))).toEqual(["a", "c"]);
    }
    // Another organization's list is not its organization's: untouched.
    expect(ids(queryClient.getQueryData<SessionsCache>(otherOrg))).toEqual(["a", "b", "c"]);
  });
});

describe("a turn starting, in the open filter's list", () => {
  const NOW = "2026-11-17T09:00:00.000Z";
  const ids = (cache: SessionsCache | undefined) =>
    cache?.pages.map((p) => p.data.map((s) => s.id));

  it("marks a listed conversation generating and moves it to the head", () => {
    const next = startTurnRow(twoPages(), { id: "c", created: null, now: NOW });
    expect(ids(next)).toEqual([["c", "a", "b"], []]);
    expect(next!.pages[0]!.data[0]).toMatchObject({
      generating: true,
      active_runs: 0,
      model_id: null,
      generation: null,
      updatedAt: NOW,
      spaceId: "spc_a",
    });
  });

  it("makes the row of the conversation the turn creates, with its origin as its only space", () => {
    const next = startTurnRow(twoPages(), {
      id: "new",
      created: {
        originSpaceId: "spc_b",
        restricted: true,
        model: { model_id: "mdl_opus", generation: null },
      },
      now: NOW,
    });
    expect(next!.pages[0]!.data[0]).toEqual({
      id: "new",
      title: null,
      unread: false,
      spaceId: "spc_b",
      restricted: true,
      space_ids: ["spc_b"],
      generating: true,
      active_runs: 0,
      model_id: "mdl_opus",
      generation: null,
      updatedAt: NOW,
    });
    expect(
      startTurnRow(undefined, {
        id: "new",
        created: { originSpaceId: null, restricted: false, model: NO_MODEL_CHOICE },
        now: NOW,
      })!.pages[0]!.data[0]!.space_ids,
    ).toEqual([]);
  });

  it("leaves out an existing conversation the filter does not list", () => {
    const prev = twoPages();
    expect(startTurnRow(prev, { id: "elsewhere", created: null, now: NOW })).toBe(prev);
    expect(startTurnRow(undefined, { id: "elsewhere", created: null, now: NOW })).toBeUndefined();
  });
});

describe("a conversation's read", () => {
  const history: SessionHistory = {
    ...row("chs_1"),
    head_turn_id: null,
    versions: [],
    skills: {
      skillDiscovery: true,
      pins: [{ id: "@acme/tone", status: "injected", chars: 120 }],
    },
    usage: { input_tokens: 0, output_tokens: 0 },
    cost: null,
    cost_pricing_status: null,
    createdAt: "",
  };

  it("is keyed as the host's typed client keys the conversation, apart from the list prefix", () => {
    const { queryKey } = sessionQuery(transportOver(requestAnswering()), "chs_1");
    expect([...queryKey]).toEqual([...sessionQueryKey("org_1", "chs_1")]);
    expect(queryKey.slice(0, 2)).not.toEqual([...SESSIONS_QUERY_KEY]);
    expect(queryKey[0]).toBe("get");
  });

  it("is held there: a conversation already read costs no request", async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(sessionQueryKey("org_1", "chs_1"), history);
    const request = requestAnswering();
    const read = await queryClient.fetchQuery(sessionQuery(transportOver(request), "chs_1"));
    expect(read).toBe(history);
    expect(request.calls).toHaveLength(0);
  });

  it("is null for a conversation the caller does not have", async () => {
    const queryClient = new QueryClient();
    const request = requestAnswering(() => new Response(null, { status: 404 }));
    const read = await queryClient.fetchQuery(sessionQuery(transportOver(request), "chs_gone"));
    expect(read).toBeNull();
    expect(request.calls.map((c) => c.path)).toEqual(["/api/orgs/org_1/chat/sessions/chs_gone"]);
  });

  it("reads nothing without a conversation or a transport", () => {
    const request = requestAnswering();
    expect(sessionQuery(transportOver(request), null).queryFn).toBe(skipToken);
    expect(sessionQuery(null, "chs_1").queryFn).toBe(skipToken);
  });
});
