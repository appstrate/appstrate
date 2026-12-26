// SPDX-License-Identifier: Apache-2.0

import { useEffect, useRef } from "react";
import {
  partialMatchKey,
  useQueryClient,
  type InvalidateOptions,
  type QueryClient,
} from "@tanstack/react-query";
import { useCanReach } from "./use-can-reach";
import { useSpaces } from "./use-spaces";
import { spacesWhere } from "../lib/space-lists";
import { canReadRuns } from "@appstrate/core/permissions";
import { realtimeOrgUrl } from "@appstrate/core/realtime-url";
import { SESSIONS_QUERY_KEY as CHAT_SESSIONS_QUERY_KEY } from "@appstrate/module-chat/unread";
import { chatSessionUpdateEventSchema } from "@appstrate/shared-types";
import { applyCacheEffects } from "../lib/cache-effects";
import { endPreviewIfRefused } from "../lib/view-as-refusal";
import { conversationKey } from "../lib/run-conversation";
import { publishRunStreamOpen, publishRunUpdate } from "../lib/run-updates";
import { followSseStream } from "@appstrate/ui/sse-reconnect";
import { useViewAsHeader } from "../stores/view-as-store";
import {
  runKeys,
  paginatedRunsKeys,
  runConversationKeys,
  runTreeKeys,
  packageKeys,
  agentsKeys,
  scheduleKeys,
  persistenceKeys,
  invalidatePaths,
  ACROSS_SPACES,
  orgKeys,
} from "../lib/query-keys";
import {
  type AgentDetail,
  type EnrichedRun,
  type RunUpdateEvent,
  TERMINAL_RUN_STATUSES,
  runUpdateEventSchema,
  runUpdateToRunPatch,
} from "@appstrate/shared-types";
import { useChatPath, useCurrentOrgId } from "./use-scope";
import { ALL_SPACES } from "@appstrate/core/dashboard-addresses";

/**
 * Which queries a `chat_session_update` for `sessionId` must refetch: the session list always;
 * the session detail, its stored transcript, the integrations it reached and the organization's file list only when keyed
 * on this session (a conversation's files span its spaces, so they are read on the organization
 * route). `sessionId` undefined (unparsable frame, reconnect) → all: a missed signal must never
 * leave a stale sidebar.
 */
export function matchesChatSessionQuery(
  queryKey: readonly unknown[],
  sessionId: string | undefined,
): boolean {
  const [method, path] = queryKey;
  // A keyset-paged read carries a marker before its `init` (`pagedQueryKey`).
  const init = queryKey[2] === "paged" ? queryKey[3] : queryKey[2];
  if (method === CHAT_SESSIONS_QUERY_KEY[0] && path === CHAT_SESSIONS_QUERY_KEY[1]) return true;
  if (method !== "get") return false;
  if (
    path === "/api/orgs/{orgId}/chat/sessions/{id}" ||
    path === "/api/orgs/{orgId}/chat/sessions/{id}/transcript" ||
    path === "/api/orgs/{orgId}/chat/sessions/{id}/integrations"
  ) {
    return sessionId === undefined || readPathId(init) === sessionId;
  }
  if (path === "/api/orgs/{orgId}/files") {
    return sessionId === undefined || readContextChatSessionId(init) === sessionId;
  }
  return false;
}

function readPathId(init: unknown): unknown {
  const params = (init as { params?: { path?: { id?: unknown } } } | undefined)?.params;
  return params?.path?.id;
}

function readContextChatSessionId(init: unknown): unknown {
  const params = (
    init as { params?: { query?: { context_chat_session_id?: unknown } } } | undefined
  )?.params;
  return params?.query?.context_chat_session_id;
}

/**
 * The reads a frame moves. A read in flight left before the frame, and React Query joins rather
 * than restarts one that holds no data yet (a conversation's detail on every mount): it is awaited
 * and followed by one read, never cancelled, never taken for the answer (`applyCacheEffects`).
 */
function refreshChatSession(qc: QueryClient, sessionId: string | undefined) {
  void applyCacheEffects(qc, [{ refresh: (key) => matchesChatSessionQuery(key, sessionId) }]);
}

/**
 * A turn emits one frame per write, in bursts (≥5 within ~25 ms when it settles). Long enough to
 * hold a burst and the echo of the mark-read it triggers, short enough that the burst's last
 * write (the spinner going off) shows well ahead of the list's own backstop poll.
 */
const CHAT_SESSION_WINDOW_MS = 500;

/**
 * The `chat_session_update` frames of one conversation (`undefined`: a frame that cannot be read,
 * every conversation): the first one refreshes at once (the spinner, the unread badge and the
 * title react within a round trip), the ones behind it share one refresh per window. Exported for
 * its test.
 */
export function createChatSessionInvalidator(
  getQueryClient: () => QueryClient,
  delayMs = CHAT_SESSION_WINDOW_MS,
): KeyedThrottle<string | undefined> {
  return createKeyedThrottle((sessionId) => refreshChatSession(getQueryClient(), sessionId), {
    delayMs,
    leading: true,
  });
}

/** The conversation a `chat_session_update` frame names, `undefined` when it cannot be read. Exported for its test. */
export function parseChatSessionId(raw: string): string | undefined {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return undefined; // malformed frame → unscoped
  }
  const parsed = chatSessionUpdateEventSchema.safeParse(json);
  return parsed.success ? parsed.data.sessionId : undefined;
}

interface KeyedThrottle<K> {
  schedule: (key: K) => void;
  dispose: () => void;
}

/**
 * At most one `run(key)` per key per `delayMs`, and the last event of a burst is always served:
 * by the call that ends its window. With `leading`, the first event of a quiet key runs at once.
 * Throttle, not debounce: a window is armed by its first event and never pushed back.
 */
function createKeyedThrottle<K>(
  run: (key: K) => void,
  { delayMs, leading }: { delayMs: number; leading: boolean },
): KeyedThrottle<K> {
  // One entry per open window; `owed`: an event still waits for the call that ends it.
  const windows = new Map<string, { timer: ReturnType<typeof setTimeout>; owed: boolean }>();

  const open = (id: string, key: K, owed: boolean) => {
    const timer = setTimeout(() => {
      const ended = windows.get(id);
      windows.delete(id);
      if (!ended?.owed) return;
      run(key);
      // A call that follows a leading one opens a window too, or a steady stream would run twice per window.
      if (leading) open(id, key, false);
    }, delayMs);
    windows.set(id, { timer, owed });
  };

  return {
    schedule(key) {
      const id = JSON.stringify(key ?? null);
      const current = windows.get(id);
      if (current) {
        current.owed = true;
        return;
      }
      if (leading) run(key);
      open(id, key, !leading);
    },
    dispose() {
      for (const { timer } of windows.values()) clearTimeout(timer);
      windows.clear();
    },
  };
}

const RUN_LIST_WINDOW_MS = 2000;

/** Throttle (~2s) for the BROAD invalidations a `run_update` triggers: run caches are patched in place, a refetch fan-out per SSE message is not. */
type BroadInvalidator = KeyedThrottle<readonly unknown[]>;

/**
 * Re-reads every query under one of `keys`. Frames keep coming while runs go: cancelling the read in
 * flight at each would lose the page a reader asked for, and never let a slow list answer.
 */
function refreshUnder(qc: QueryClient, keys: readonly (readonly unknown[])[]) {
  void applyCacheEffects(qc, [
    { refresh: (queryKey) => keys.some((key) => partialMatchKey(queryKey, key)) },
  ]);
}

/** Exported for its test. At most one refresh per key per `delayMs` per tab. */
export function createBroadInvalidator(
  getQueryClient: () => QueryClient,
  delayMs = RUN_LIST_WINDOW_MS,
): BroadInvalidator {
  return createKeyedThrottle((key) => refreshUnder(getQueryClient(), [key]), {
    delayMs,
    leading: false,
  });
}

/**
 * Single writer of the run-detail cache from a `run_update` frame; `false` when the frame is
 * dropped as stale (a snapshot can predate a live frame, and status only moves on).
 */
export function patchRunDetail(
  qc: QueryClient,
  orgId: string,
  spaceId: string,
  evt: RunUpdateEvent,
): boolean {
  const key = runKeys.detail(orgId, spaceId, evt.id);
  const cached = qc.getQueryData<EnrichedRun>(key);
  if (
    cached &&
    TERMINAL_RUN_STATUSES.has(cached.status) &&
    !TERMINAL_RUN_STATUSES.has(evt.status)
  ) {
    return false;
  }
  const patch = runUpdateToRunPatch(evt);
  qc.setQueryData<EnrichedRun>(key, (prev) => (prev ? { ...prev, ...patch } : prev));
  return true;
}

/**
 * Re-reads what a run settles when it ends: its details, its files, its memory, what a
 * conversation reached with it, and what it cost.
 */
export function refreshEndedRun(qc: QueryClient, orgId: string, spaceId: string): void {
  qc.invalidateQueries({ queryKey: runKeys.inSpace(orgId, spaceId) });
  refreshUnder(qc, [
    ["get", "/api/files"],
    ["get", "/api/orgs/{orgId}/files"],
  ]);
  qc.invalidateQueries({ queryKey: persistenceKeys.all });
  void invalidatePaths(qc, ["/api/billing"]);
  // The integrations a conversation reached include its runs': no chat frame says a run ended.
  void invalidatePaths(qc, ["/api/orgs/{orgId}/chat/sessions/{id}/integrations"]);
}

/** Typed reads no key can narrow by space: the space rides a header filled when the request leaves, or the read spans spaces. */
const ORG_WIDE_RUN_READS = [
  ["get", "/api/runs"],
  // The conversation panel's runs, every space's: its list, what they add up to, the one it opens.
  ["get", "/api/orgs/{orgId}/runs"],
  ["get", "/api/orgs/{orgId}/runs/summary"],
  ["get", "/api/orgs/{orgId}/runs/{id}"],
] as const;

/**
 * The list/agent caches a frame of `spaceId` moves but cannot patch in place: that space's and
 * the ones spanning spaces (`ACROSS_SPACES`), never another space's. Exported for its test.
 */
export function broadRunKeys(orgId: string, spaceId: string): readonly (readonly unknown[])[] {
  return [
    ...[spaceId, ACROSS_SPACES].flatMap((space) => [
      paginatedRunsKeys.inSpace(orgId, space),
      agentsKeys.list(orgId, space),
      // Agent detail keys extend the list's: the prefix refreshes them.
      packageKeys.list("agents", orgId, space),
    ]),
    ...ORG_WIDE_RUN_READS,
  ];
}

/** What a gap may have moved in ANY space: {@link broadRunKeys} for every space, every tree and every conversation. */
export function orgRunKeys(orgId: string): readonly (readonly unknown[])[] {
  return [
    paginatedRunsKeys.inOrg(orgId),
    agentsKeys.inOrg(orgId),
    packageKeys.familyInOrg("agents", orgId),
    ...ORG_WIDE_RUN_READS,
    runTreeKeys.all,
    runConversationKeys.all,
  ];
}

/** Refetch the run families after a gap. */
function reconcileRunQueries(qc: QueryClient, orgId: string) {
  for (const queryKey of [runKeys.all, ...orgRunKeys(orgId)]) {
    qc.invalidateQueries({ queryKey }, KEEP_IN_FLIGHT);
  }
}

/**
 * A connection after a gap refetches what the lost frames would have moved; only a scope's first
 * attempt owes nothing. Coverage lives in the query cache, so a wipe forgets it. A frame between
 * a read and the subscription is lost until the next gap or refetch.
 */
export function trackStreamGaps(
  getQueryClient: () => QueryClient,
  orgId: string,
  scope: string,
): StreamGaps {
  getQueryClient().setQueryDefaults(STREAM_COVERAGE, { gcTime: Infinity });
  const coverageKey = [...STREAM_COVERAGE, scope];
  let gap = getQueryClient().getQueryData(coverageKey) !== undefined;
  let lastRunReconcileAt = 0;
  let lastSpacesRefreshAt = -Infinity;
  return {
    missed(now = Date.now()) {
      gap = true;
      // The server ends the stream when the grants may have moved, and a refusal stops it: re-read
      // what `channels` derive from (the spaces, the org role off `["orgs"]`) so it reopens on them.
      if (now - lastSpacesRefreshAt >= RUN_RECONCILE_MIN_INTERVAL_MS) {
        lastSpacesRefreshAt = now;
        const qc = getQueryClient();
        void invalidatePaths(qc, ["/api/spaces"]);
        void qc.invalidateQueries({ queryKey: orgKeys.all });
      }
    },
    connected(now) {
      const qc = getQueryClient();
      qc.setQueryData(coverageKey, true);
      if (!gap) {
        gap = true;
        return;
      }
      void qc.invalidateQueries(
        { predicate: (q) => matchesChatSessionQuery(q.queryKey, undefined) },
        KEEP_IN_FLIGHT,
      );
      // A stream dropped in a loop would otherwise sweep the run caches at ~1 Hz.
      if (now - lastRunReconcileAt >= RUN_RECONCILE_MIN_INTERVAL_MS) {
        lastRunReconcileAt = now;
        reconcileRunQueries(qc, orgId);
      }
    },
  };
}

// A read in flight at connect time left after the gap: restarting it issues it twice.
const KEEP_IN_FLIGHT: InvalidateOptions = { cancelRefetch: false };
const RUN_RECONCILE_MIN_INTERVAL_MS = 10_000;
const STREAM_COVERAGE = ["realtime-covered"] as const;

interface StreamGaps {
  missed: (now?: number) => void;
  connected: (now: number) => void;
}

/** The details held of the runs that wait for an answer, of one conversation when it is named. */
function waitingRunKeys(qc: QueryClient, orgId: string, conversationId?: string) {
  return qc
    .getQueriesData<EnrichedRun>({ queryKey: runKeys.inOrg(orgId) })
    .flatMap(([key, run]) =>
      run?.question?.awaiting && (!conversationId || conversationKey(run) === conversationId)
        ? [key]
        : [],
    );
}

/** The agent details held whose last run waits for an answer. */
function waitingAgentKeys(qc: QueryClient, orgId: string) {
  return qc
    .getQueriesData<Partial<AgentDetail>>({ queryKey: packageKeys.familyInOrg("agents", orgId) })
    .flatMap(([key, agent]) =>
      agent?.last_run?.status === "input_required" && !agent.last_run.answered ? [key] : [],
    );
}

/**
 * The runs a conversation's frame moves: its messages, which no `run_update` carries, and those that
 * wait for the answer one of them may be.
 */
function refreshChatRuns(qc: QueryClient, broad: BroadInvalidator, orgId: string) {
  broad.schedule(paginatedRunsKeys.inOrg(orgId));
  broad.schedule(runConversationKeys.inOrg(orgId));
  for (const key of [...waitingRunKeys(qc, orgId), ...waitingAgentKeys(qc, orgId)]) {
    broad.schedule(key);
  }
}

/** Exported for its test. Each frame is handled in its own space: the stream spans the organization. */
export function handleSSEMessage(
  qc: QueryClient,
  broad: BroadInvalidator,
  orgId: string,
  raw: string,
) {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return; // malformed frame
  }
  const parsed = runUpdateEventSchema.safeParse(json);
  if (!parsed.success) return;
  const evt = parsed.data;
  const { status, scheduleId, spaceId } = evt;
  publishRunUpdate(evt);
  // Frame dropped as stale — nothing below may move on it either.
  if (!patchRunDetail(qc, orgId, spaceId, evt)) return;

  for (const key of broadRunKeys(orgId, spaceId)) broad.schedule(key);
  // Its own tree alone: a root (a run launched through MCP is one) names no root but itself.
  broad.schedule(runTreeKeys.of(orgId, evt.rootRunId ?? evt.id));
  // Every one held: a message also draws the runs below it, whose frames name the tree's root alone.
  broad.schedule(runConversationKeys.inOrg(orgId));

  if (evt.conversationId) {
    // It may answer the question an earlier run waits on: no frame of that run says so.
    for (const key of waitingRunKeys(qc, orgId, evt.conversationId)) broad.schedule(key);
  }

  if (scheduleId) {
    qc.invalidateQueries({ queryKey: scheduleKeys.runs(orgId, spaceId, scheduleId) });
    qc.invalidateQueries({ queryKey: scheduleKeys.detail(orgId, spaceId, scheduleId) });
    qc.invalidateQueries({ queryKey: scheduleKeys.list(orgId, spaceId) });
    // A list spanning spaces holds this space's schedules too.
    qc.invalidateQueries({ queryKey: scheduleKeys.list(orgId, ACROSS_SPACES) });
  }

  if (!TERMINAL_RUN_STATUSES.has(status)) return;
  refreshEndedRun(qc, orgId, spaceId);
  if (evt.conversationId) {
    // It has read the messages before it, which any schedule of the space may have launched.
    for (const space of [spaceId, ACROSS_SPACES]) broad.schedule(scheduleKeys.list(orgId, space));
    broad.schedule(scheduleKeys.detailsInSpace(orgId, spaceId));
  }
}

/**
 * The channels the caller can receive; connections reach the cache
 * through the change feed (`use-change-feed.ts`). An effect dep: a new set reopens the stream. Exported for its test. */
export function globalStreamChannels(caller: { readsRuns: boolean; readsChat: boolean }): string {
  return [
    ...(caller.readsRuns ? ["run_update"] : []),
    ...(caller.readsChat ? ["chat_session_update"] : []),
  ].join(",");
}

/** Whether some listed space reads runs; `null` until the listing answers. */
export function readsRunsInSomeSpace(spaces: Parameters<typeof spacesWhere>[0]): boolean | null {
  return spaces ? spacesWhere(spaces, (can) => canReadRuns(can)).length > 0 : null;
}

/**
 * The organization stream: one SSE subscription for every space the session reads, followed by
 * `followSseStream` (fetch + ReadableStream, NOT EventSource — do not convert).
 */
function useOrgStream(channels: string | null) {
  const qc = useQueryClient();
  const orgId = useCurrentOrgId();
  // Like the org/space ids: else the stream keeps filling the cache with the other authority's rows.
  const viewAs = useViewAsHeader();
  const qcRef = useRef(qc);
  useEffect(() => {
    qcRef.current = qc;
  });

  useEffect(() => {
    if (!orgId || !channels) return;

    const controller = new AbortController();
    const broad = createBroadInvalidator(() => qcRef.current);
    const chatSessions = createChatSessionInvalidator(() => qcRef.current);

    const reconciler = trackStreamGaps(() => qcRef.current, orgId, JSON.stringify([orgId, viewAs]));

    const url = realtimeOrgUrl({ orgId, channels: channels.split(","), viewAs });
    void followSseStream(url, controller.signal, {
      onOpen: () => {
        reconciler.connected(Date.now());
        publishRunStreamOpen();
      },
      onFrame: ({ event, data }) => {
        if (event === "run_update" && data) {
          handleSSEMessage(qcRef.current, broad, orgId, data);
        } else if (event === "chat_session_update" && data) {
          chatSessions.schedule(parseChatSessionId(data));
          refreshChatRuns(qcRef.current, broad, orgId);
        }
      },
      // A refused persona also ends the preview the banner still claims.
      onRejected: endPreviewIfRefused,
      onRetry: () => reconciler.missed(),
    });

    return () => {
      controller.abort();
      broad.dispose();
      chatSessions.dispose();
    };
  }, [orgId, viewAs, channels]);
}

/** Mounted once per tab in the Work shell: whatever the address, one stream for the organization. */
export function useGlobalRunSync() {
  const { data: spaces } = useSpaces();
  const canReach = useCanReach();
  const chat = useChatPath();
  const readsRuns = readsRunsInSomeSpace(spaces);
  // Null until the grants are listed, or the stream would open without `run_update` and reopen.
  const channels =
    readsRuns === null
      ? null
      : globalStreamChannels({
          readsRuns,
          readsChat: canReach(chat(undefined, ALL_SPACES)),
        });
  useOrgStream(channels);
}
