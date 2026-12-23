// SPDX-License-Identifier: Apache-2.0

/**
 * `matchesChatSessionQuery` — the scoping rule behind the `chat_session_update`
 * invalidation: a frame refetches the list, and only the detail and the file
 * list of its own conversation, never a run's file tab, the gallery or another
 * conversation's sidebar.
 *
 * `createChatSessionInvalidator` — how many reads a turn's frames cost. A turn
 * emits one frame per write, in bursts (≥5 within ~25 ms when it settles); each
 * used to invalidate, restarting the reads in flight. The first frame of a
 * conversation still refreshes at once, the rest of the burst shares one read.
 */

import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test";
import { QueryClient, QueryObserver, type QueryKey } from "@tanstack/react-query";
import { pagedQueryKey } from "@appstrate/ui/keyset-paging";
import { trackReadStarts } from "../../lib/cache-effects";
import {
  createChatSessionInvalidator,
  matchesChatSessionQuery,
  parseChatSessionId,
  trackStreamGaps,
} from "../use-global-run-sync.ts";

const HEADER = { "X-Org-Id": "org_1" };
const SESSIONS_LIST_KEY = ["chat", "sessions"];
const detailKey = (id: string) => [
  "get",
  "/api/orgs/{orgId}/chat/sessions/{id}",
  { params: { path: { orgId: "org_1", id } } },
];
const transcriptKey = (id: string) => [
  "get",
  "/api/orgs/{orgId}/chat/sessions/{id}/transcript",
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
const pagedFilesKey = (query: Record<string, unknown>) =>
  pagedQueryKey("/api/orgs/{orgId}/files", { params: { path: { orgId: "org_1" }, query } });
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

  it("scopes the stored transcript to the frame's session", () => {
    expect(matchesChatSessionQuery(transcriptKey("chs_a"), "chs_a")).toBe(true);
    expect(matchesChatSessionQuery(transcriptKey("chs_b"), "chs_a")).toBe(false);
    expect(matchesChatSessionQuery(transcriptKey("chs_b"), undefined)).toBe(true);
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

  it("reads the session of a keyset-paged file list, whatever its search and filter", () => {
    const ofA = { context_chat_session_id: "chs_a", q: "rapport", purpose: "agent_output" };
    expect(matchesChatSessionQuery(pagedFilesKey(ofA), "chs_a")).toBe(true);
    expect(matchesChatSessionQuery(pagedFilesKey(ofA), "chs_b")).toBe(false);
    expect(matchesChatSessionQuery(pagedFilesKey({ limit: 25 }), "chs_a")).toBe(false);
    expect(matchesChatSessionQuery(pagedFilesKey(ofA), undefined)).toBe(true);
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

  /** Lets the reads in flight answer: they resolve at once, on microtasks. */
  const answered = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };

  /** Feeds raw frames like the stream does, to mounted queries; records the reads they cost. */
  async function stream() {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    // The fake timers do not move the page's clock: the test moves both.
    let now = 0;
    const stopTracking = trackReadStarts(qc, () => now);
    const reads: QueryKey[] = [];
    const unsubscribes = CACHED.map((queryKey) =>
      new QueryObserver(qc, {
        queryKey,
        staleTime: Infinity,
        queryFn: () => (reads.push(queryKey), Promise.resolve(null)),
      }).subscribe(() => {}),
    );
    await answered();
    reads.length = 0;
    // The frames come later than the mount's reads.
    now = 1000;
    const invalidator = createChatSessionInvalidator(() => qc, WINDOW_MS);
    return {
      reads,
      receive: async (raw: string) => {
        invalidator.schedule(parseChatSessionId(raw));
        await answered();
      },
      advance: async (ms: number) => {
        now += ms;
        jest.advanceTimersByTime(ms);
        await answered();
      },
      dispose: () => {
        invalidator.dispose();
        for (const unsubscribe of unsubscribes) unsubscribe();
        stopTracking();
      },
    };
  }

  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("reads at once on the first frame, then once for the rest of the burst", async () => {
    const { reads, receive, advance, dispose } = await stream();

    await receive(frame("chs_a"));
    // Leading: the spinner and the unread badge do not wait for the window.
    expect(reads).toEqual(FOR_A);

    // The settling turn's other writes, ~5 ms apart.
    for (let i = 0; i < 5; i++) {
      await advance(5);
      await receive(frame("chs_a"));
    }
    expect(reads).toEqual(FOR_A);

    // Trailing: the burst's last write is read, once.
    await advance(WINDOW_MS);
    expect(reads).toEqual([...FOR_A, ...FOR_A]);

    await advance(WINDOW_MS * 4);
    expect(reads).toEqual([...FOR_A, ...FOR_A]);
    dispose();
  });

  it("costs a lone frame one read, and the next quiet frame leads again", async () => {
    const { reads, receive, advance, dispose } = await stream();

    await receive(frame("chs_a"));
    await advance(WINDOW_MS);
    expect(reads).toEqual(FOR_A);

    // The title of a first turn lands seconds after the turn settled.
    await advance(3000);
    await receive(frame("chs_a"));
    expect(reads).toEqual([...FOR_A, ...FOR_A]);
    dispose();
  });

  it("does not swallow another conversation's frame inside the window", async () => {
    const { reads, receive, advance, dispose } = await stream();

    await receive(frame("chs_a"));
    await advance(10);
    await receive(frame("chs_b"));
    expect(reads).toEqual([...FOR_A, ...FOR_B]);

    await advance(10);
    await receive(frame("chs_b"));
    // Each conversation ends its own window: nothing is owed to the first, one read to the second.
    await advance(WINDOW_MS);
    expect(reads).toEqual([...FOR_A, ...FOR_B, ...FOR_B]);
    dispose();
  });

  it("holds a steady stream of frames to one read per window", async () => {
    const { reads, receive, advance, dispose } = await stream();

    // 2 s of frames at 10 Hz: the leading one, then one as each window ends.
    for (let i = 0; i < 20; i++) {
      await receive(frame("chs_a"));
      await advance(100);
    }
    const rounds = 1 + 2000 / WINDOW_MS;
    expect(reads.length).toBe(rounds * FOR_A.length);

    await advance(WINDOW_MS * 4);
    expect(reads.length).toBe(rounds * FOR_A.length);
    dispose();
  });

  it("refetches every conversation on a frame it cannot read", async () => {
    const { reads, receive, dispose } = await stream();

    await receive("not json");
    await receive(JSON.stringify({ orgId: "org_1" }));
    expect(reads).toEqual([SESSIONS_LIST_KEY, detailKey("chs_a"), detailKey("chs_b")]);
    dispose();
  });

  it("cancels the owed read on dispose (unmount, organization change)", async () => {
    const { reads, receive, advance, dispose } = await stream();

    await receive(frame("chs_a"));
    await receive(frame("chs_a"));
    dispose();
    await advance(WINDOW_MS * 2);

    expect(reads).toEqual(FOR_A);
  });
});

/**
 * A frame says the conversation moved AFTER any read already in flight left. React Query joins
 * such a read instead of restarting it when it is the query's first (no data yet: every mount of
 * a conversation's detail, `gcTime: 0`) or when the invalidation asks to (`cancelRefetch: false`,
 * the reconnect), then clears the invalidated flag when it lands: the answer computed before the
 * frame would be held as fresh, and nothing reads a `staleTime: Infinity` query again.
 */
describe("a frame landing while a read is in flight", () => {
  const WINDOW_MS = 30;
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  const windowEnds = () => new Promise((resolve) => setTimeout(resolve, WINDOW_MS * 2));

  /** The app's client, and one mounted query whose reads are counted and held until released. */
  function mounted(queryKey: QueryKey) {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const stopTracking = trackReadStarts(qc);
    const reads: Array<(answer: string) => void> = [];
    const observer = new QueryObserver(qc, {
      queryKey,
      staleTime: Infinity,
      queryFn: () => new Promise<string>((resolve) => reads.push(resolve)),
    });
    const unsubscribe = observer.subscribe(() => {});
    const invalidator = createChatSessionInvalidator(() => qc, WINDOW_MS);
    return {
      qc,
      reads,
      held: () => qc.getQueryData(queryKey),
      receive: (sessionId: string) => invalidator.schedule(sessionId),
      dispose: () => (invalidator.dispose(), unsubscribe(), stopTracking()),
    };
  }

  it("reads once more after a first read the frame could not restart", async () => {
    const { reads, held, receive, dispose } = mounted(detailKey("chs_a"));
    expect(reads).toHaveLength(1);

    receive("chs_a");
    reads[0]!("before the frame");
    await tick();

    expect(reads).toHaveLength(2);
    reads[1]!("after the frame");
    await tick();
    expect(held()).toBe("after the frame");
    dispose();
  });

  it("reads once more after a read the reconnect joined", async () => {
    const { qc, reads, held, receive, dispose } = mounted(detailKey("chs_a"));
    reads[0]!("mount");
    await tick();

    // A gap, then a read in flight when the stream reopens: the reconnect leaves it be.
    void qc.refetchQueries({ queryKey: detailKey("chs_a") });
    const stream = trackStreamGaps(() => qc, "org_1", "org_1/spc_1");
    stream.missed();
    stream.connected(0);
    expect(reads).toHaveLength(2);

    receive("chs_a");
    reads[1]!("before the frame");
    await tick();
    expect(reads).toHaveLength(3);
    reads[2]!("after the frame");
    await tick();

    expect(held()).toBe("after the frame");
    dispose();
  });

  it("costs a burst of five frames two reads, none cancelled", async () => {
    const { reads, held, receive, dispose } = mounted(detailKey("chs_a"));
    reads[0]!("mount");
    await tick();

    for (let i = 0; i < 5; i++) receive("chs_a");
    await tick();
    // Leading: one read, in flight while the rest of the burst lands.
    expect(reads).toHaveLength(2);

    await windowEnds();
    // Trailing: it waits for the read in flight, it does not restart it.
    expect(reads).toHaveLength(2);
    reads[1]!("leading");
    await tick();
    expect(reads).toHaveLength(3);
    reads[2]!("trailing");
    await tick();

    expect(held()).toBe("trailing");
    await windowEnds();
    expect(reads).toHaveLength(3);
    dispose();
  });
});
