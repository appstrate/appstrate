// SPDX-License-Identifier: Apache-2.0

/**
 * `matchesChatSessionQuery` — the scoping rule behind the `chat_session_update`
 * invalidation: a frame refetches the list, and only the detail and the file
 * list of its own conversation, never a run's file tab, the gallery or another
 * conversation's sidebar.
 *
 * `createChatSessionInvalidator` — how many invalidations a turn's frames cost.
 * A turn emits one frame per write, in bursts (≥5 within ~25 ms when it
 * settles); each used to invalidate, restarting the reads in flight. The first
 * frame of a conversation still invalidates at once, the rest of the burst
 * shares one invalidation.
 */

import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import {
  createChatSessionInvalidator,
  matchesChatSessionQuery,
  parseChatSessionId,
} from "../use-global-run-sync.ts";

const HEADER = { "X-Org-Id": "org_1" };
const SESSIONS_LIST_KEY = ["chat", "sessions"];
const detailKey = (id: string) => [
  "get",
  "/api/orgs/{orgId}/chat/sessions/{id}",
  { params: { path: { orgId: "org_1", id } } },
];
const integrationsKey = (id: string) => [
  "get",
  "/api/orgs/{orgId}/chat/sessions/{id}/integrations",
  { params: { path: { orgId: "org_1", id } } },
];
const filesForSessionKey = (id: string) => [
  "get",
  "/api/orgs/{orgId}/files",
  { params: { path: { orgId: "org_1" }, query: { context_chat_session_id: id, limit: 100 } } },
];
const ORG_FILES_KEY = ["get", "/api/orgs/{orgId}/files", { params: { path: { orgId: "org_1" } } }];
const FILES_FOR_RUN_KEY = [
  "get",
  "/api/files",
  { params: { query: { runId: "run_1", purpose: "agent_output" }, header: HEADER } },
];
const FILES_GALLERY_KEY = ["get", "/api/files", { params: { query: {}, header: HEADER } }];
const RUNS_KEY = ["get", "/api/runs", { params: { header: HEADER } }];

describe("matchesChatSessionQuery", () => {
  it("always includes the session list", () => {
    expect(matchesChatSessionQuery(SESSIONS_LIST_KEY, "chs_a")).toBe(true);
    expect(matchesChatSessionQuery(SESSIONS_LIST_KEY, undefined)).toBe(true);
  });

  it("scopes the session detail to the frame's session", () => {
    expect(matchesChatSessionQuery(detailKey("chs_a"), "chs_a")).toBe(true);
    expect(matchesChatSessionQuery(detailKey("chs_b"), "chs_a")).toBe(false);
  });

  it("scopes the integrations a session reached to the frame's session", () => {
    expect(matchesChatSessionQuery(integrationsKey("chs_a"), "chs_a")).toBe(true);
    expect(matchesChatSessionQuery(integrationsKey("chs_b"), "chs_a")).toBe(false);
    expect(matchesChatSessionQuery(integrationsKey("chs_b"), undefined)).toBe(true);
  });

  it("scopes the file list to the page filtered on that session (negative control)", () => {
    expect(matchesChatSessionQuery(filesForSessionKey("chs_a"), "chs_a")).toBe(true);
    expect(matchesChatSessionQuery(filesForSessionKey("chs_b"), "chs_a")).toBe(false);
    expect(matchesChatSessionQuery(FILES_FOR_RUN_KEY, "chs_a")).toBe(false);
    expect(matchesChatSessionQuery(FILES_GALLERY_KEY, "chs_a")).toBe(false);
  });

  it("leaves the space file route alone, whatever its filter", () => {
    const spaceFiles = [
      "get",
      "/api/files",
      { params: { query: { context_chat_session_id: "chs_a" }, header: HEADER } },
    ];
    expect(matchesChatSessionQuery(spaceFiles, "chs_a")).toBe(false);
    expect(matchesChatSessionQuery(spaceFiles, undefined)).toBe(false);
  });

  it("falls back to the whole family when the session id is unknown (reconnect)", () => {
    expect(matchesChatSessionQuery(detailKey("chs_b"), undefined)).toBe(true);
    expect(matchesChatSessionQuery(filesForSessionKey("chs_b"), undefined)).toBe(true);
    expect(matchesChatSessionQuery(ORG_FILES_KEY, undefined)).toBe(true);
  });

  it("never touches queries outside the three chat families", () => {
    expect(matchesChatSessionQuery(RUNS_KEY, "chs_a")).toBe(false);
    expect(matchesChatSessionQuery(RUNS_KEY, undefined)).toBe(false);
    expect(matchesChatSessionQuery(["run", "run_1"], "chs_a")).toBe(false);
  });

  it("drives a predicate invalidation that leaves the other session's files fresh", async () => {
    const qc = new QueryClient();
    for (const key of [
      SESSIONS_LIST_KEY,
      detailKey("chs_a"),
      detailKey("chs_b"),
      filesForSessionKey("chs_a"),
      filesForSessionKey("chs_b"),
      FILES_FOR_RUN_KEY,
      RUNS_KEY,
    ]) {
      qc.setQueryData(key, []);
    }

    await qc.invalidateQueries({ predicate: (q) => matchesChatSessionQuery(q.queryKey, "chs_a") });

    const invalidated = (key: readonly unknown[]) => qc.getQueryState(key)?.isInvalidated;
    expect(invalidated(SESSIONS_LIST_KEY)).toBe(true);
    expect(invalidated(detailKey("chs_a"))).toBe(true);
    expect(invalidated(filesForSessionKey("chs_a"))).toBe(true);
    expect(invalidated(detailKey("chs_b"))).toBe(false);
    expect(invalidated(filesForSessionKey("chs_b"))).toBe(false);
    expect(invalidated(FILES_FOR_RUN_KEY)).toBe(false);
    expect(invalidated(RUNS_KEY)).toBe(false);
  });
});

describe("createChatSessionInvalidator", () => {
  const WINDOW_MS = 500;
  const frame = (sessionId: string) =>
    JSON.stringify({ sessionId, orgId: "org_1", userId: "usr_1" });
  const CACHED = [SESSIONS_LIST_KEY, detailKey("chs_a"), detailKey("chs_b"), RUNS_KEY];
  const FOR_A = [SESSIONS_LIST_KEY, detailKey("chs_a")];
  const FOR_B = [SESSIONS_LIST_KEY, detailKey("chs_b")];

  /** Feeds raw frames like the stream does; records, per invalidation, the cached keys it reaches. */
  function stream() {
    const invalidations: unknown[][] = [];
    const qc = {
      invalidateQueries: ({
        predicate,
      }: {
        predicate: (q: { queryKey: unknown[] }) => boolean;
      }) => (
        invalidations.push(CACHED.filter((queryKey) => predicate({ queryKey }))),
        Promise.resolve()
      ),
    } as unknown as QueryClient;
    const invalidator = createChatSessionInvalidator(() => qc, WINDOW_MS);
    return {
      invalidations,
      receive: (raw: string) => invalidator.schedule(parseChatSessionId(raw)),
      dispose: invalidator.dispose,
    };
  }

  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("invalidates at once on the first frame, then once for the rest of the burst", () => {
    const { invalidations, receive, dispose } = stream();

    receive(frame("chs_a"));
    // Leading: the spinner and the unread badge do not wait for the window.
    expect(invalidations).toEqual([FOR_A]);

    // The settling turn's other writes, ~5 ms apart.
    for (let i = 0; i < 5; i++) {
      jest.advanceTimersByTime(5);
      receive(frame("chs_a"));
    }
    expect(invalidations).toEqual([FOR_A]);

    // Trailing: the burst's last write is read, once.
    jest.advanceTimersByTime(WINDOW_MS);
    expect(invalidations).toEqual([FOR_A, FOR_A]);

    jest.advanceTimersByTime(WINDOW_MS * 4);
    expect(invalidations).toEqual([FOR_A, FOR_A]);
    dispose();
  });

  it("costs a lone frame one invalidation, and the next quiet frame leads again", () => {
    const { invalidations, receive, dispose } = stream();

    receive(frame("chs_a"));
    jest.advanceTimersByTime(WINDOW_MS);
    expect(invalidations).toEqual([FOR_A]);

    // The title of a first turn lands seconds after the turn settled.
    jest.advanceTimersByTime(3000);
    receive(frame("chs_a"));
    expect(invalidations).toEqual([FOR_A, FOR_A]);
    dispose();
  });

  it("does not swallow another conversation's frame inside the window", () => {
    const { invalidations, receive, dispose } = stream();

    receive(frame("chs_a"));
    jest.advanceTimersByTime(10);
    receive(frame("chs_b"));
    expect(invalidations).toEqual([FOR_A, FOR_B]);

    jest.advanceTimersByTime(10);
    receive(frame("chs_a"));
    receive(frame("chs_b"));
    // Each conversation ends its own window, with its own scope.
    jest.advanceTimersByTime(WINDOW_MS);
    expect(invalidations).toEqual([FOR_A, FOR_B, FOR_A, FOR_B]);
    dispose();
  });

  it("holds a steady stream of frames to one invalidation per window", () => {
    const { invalidations, receive, dispose } = stream();

    // 2 s of frames at 10 Hz: the leading one, then one as each window ends.
    for (let i = 0; i < 20; i++) {
      receive(frame("chs_a"));
      jest.advanceTimersByTime(100);
    }
    expect(invalidations.length).toBe(1 + 2000 / WINDOW_MS);

    jest.advanceTimersByTime(WINDOW_MS * 4);
    expect(invalidations.length).toBe(1 + 2000 / WINDOW_MS);
    dispose();
  });

  it("refetches every conversation on a frame it cannot read", () => {
    const { invalidations, receive, dispose } = stream();

    receive("not json");
    receive(JSON.stringify({ orgId: "org_1" }));
    expect(invalidations).toEqual([[SESSIONS_LIST_KEY, detailKey("chs_a"), detailKey("chs_b")]]);
    dispose();
  });

  it("cancels the owed invalidation on dispose (unmount, organization change)", () => {
    const { invalidations, receive, dispose } = stream();

    receive(frame("chs_a"));
    receive(frame("chs_a"));
    dispose();
    jest.advanceTimersByTime(WINDOW_MS * 2);

    expect(invalidations).toEqual([FOR_A]);
  });
});
