// SPDX-License-Identifier: Apache-2.0

import { useEffect, useRef } from "react";
import { useQueryClient, type InvalidateOptions, type QueryClient } from "@tanstack/react-query";
import { useCanReach } from "./use-can-reach";
import { useSpaces } from "./use-spaces";
import { ALL_SPACES } from "../lib/addresses";
import { spacesWhere } from "../lib/space-lists";
import { parseSseFrames } from "@appstrate/core/sse";
import { canReadRuns, VIEW_AS_QUERY } from "@appstrate/core/permissions";
import { SESSIONS_QUERY_KEY as CHAT_SESSIONS_QUERY_KEY } from "@appstrate/module-chat/unread";
import { chatSessionUpdateEventSchema } from "@appstrate/shared-types";
import { endPreviewIfRefused } from "../lib/view-as-refusal";
import {
  isRetryableStreamStatus,
  reconnectUntilRefused,
  streamBackoff,
} from "../lib/sse-reconnect";
import { useViewAsHeader } from "../stores/view-as-store";
import {
  runKeys,
  paginatedRunsKeys,
  packageKeys,
  agentsKeys,
  scheduleKeys,
  persistenceKeys,
  invalidatePaths,
  ACROSS_SPACES,
  orgKeys,
} from "../lib/query-keys";
import {
  type EnrichedRun,
  type RunUpdateEvent,
  TERMINAL_RUN_STATUSES,
  runUpdateEventSchema,
  runUpdateToRunPatch,
} from "@appstrate/shared-types";
import { useChatPath, useCurrentOrgId } from "./use-scope";

/**
 * Which queries a `chat_session_update` for `sessionId` must refetch: the session list always;
 * the session detail, the integrations it reached and the organization's file list only when keyed
 * on this session (a conversation's files span its spaces, so they are read on the organization
 * route). `sessionId` undefined (unparsable frame, reconnect) → all: a missed signal must never
 * leave a stale sidebar.
 */
export function matchesChatSessionQuery(
  queryKey: readonly unknown[],
  sessionId: string | undefined,
): boolean {
  const [method, path, init] = queryKey;
  if (method === CHAT_SESSIONS_QUERY_KEY[0] && path === CHAT_SESSIONS_QUERY_KEY[1]) return true;
  if (method !== "get") return false;
  if (
    path === "/api/orgs/{orgId}/chat/sessions/{id}" ||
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

/** Deliberately NOT throttled: the unread badge / spinner should react instantly. `raw` undefined = reconnect → unscoped. */
function handleChatSessionUpdate(qc: QueryClient, raw?: string, options?: InvalidateOptions) {
  const sessionId = raw === undefined ? undefined : parseChatSessionId(raw);
  void qc.invalidateQueries(
    { predicate: (q) => matchesChatSessionQuery(q.queryKey, sessionId) },
    options,
  );
}

function parseChatSessionId(raw: string): string | undefined {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return undefined; // malformed frame → unscoped
  }
  const parsed = chatSessionUpdateEventSchema.safeParse(json);
  return parsed.success ? parsed.data.sessionId : undefined;
}

/** Throttle (~2s) for the BROAD invalidations a `run_update` triggers: run caches are patched in place, a refetch fan-out per SSE message is not. */
interface BroadInvalidator {
  schedule: (key: readonly unknown[]) => void;
  dispose: () => void;
}

/** Exported for its test. At most one invalidation per `broadRunKeys` entry per `delayMs` per tab. */
export function createBroadInvalidator(
  getQueryClient: () => QueryClient,
  delayMs = 2000,
): BroadInvalidator {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const pending = new Map<string, readonly unknown[]>();

  const flush = () => {
    timer = null;
    const qc = getQueryClient();
    for (const key of pending.values()) {
      qc.invalidateQueries({ queryKey: key as unknown[] });
    }
    pending.clear();
  };

  return {
    schedule(key) {
      pending.set(JSON.stringify(key), key);
      // Throttle, not debounce: arm on the first event, let the burst accumulate.
      if (!timer) timer = setTimeout(flush, delayMs);
    },
    dispose() {
      if (timer) clearTimeout(timer);
      timer = null;
      pending.clear();
    },
  };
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

/** Typed reads no key can narrow by space: the space rides a header filled when the request leaves, or the read spans spaces. */
const ORG_WIDE_RUN_READS = [
  ["get", "/api/runs"],
  // The conversation panel's runs, every space's: one list per conversation.
  ["get", "/api/orgs/{orgId}/runs"],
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

/** What a gap may have moved in ANY space: {@link broadRunKeys} for every space of the organization. */
export function orgRunKeys(orgId: string): readonly (readonly unknown[])[] {
  return [
    paginatedRunsKeys.inOrg(orgId),
    agentsKeys.inOrg(orgId),
    packageKeys.familyInOrg("agents", orgId),
    ...ORG_WIDE_RUN_READS,
  ];
}

/** Refetch the run families after a gap. Run LOGS are absent on purpose: a refetch drops the breadcrumbs run-detail appends. */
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
      // The server ends the stream when the caller's grants may have moved, and a refusal on
      // reconnect stops it for good: re-read the spaces and the organizations (the space grants
      // and the org role, which `channels` derive from) so the stream reopens, or stays closed, on fresh grants.
      if (now - lastSpacesRefreshAt >= RUN_RECONCILE_MIN_INTERVAL_MS) {
        lastSpacesRefreshAt = now;
        const qc = getQueryClient();
        void invalidatePaths(qc, ["/api/spaces"]);
        // The org role is read off the organizations listing, under the pinned `["orgs"]` key.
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
      handleChatSessionUpdate(qc, undefined, KEEP_IN_FLIGHT);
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
  // Frame dropped as stale — nothing below may move on it either.
  if (!patchRunDetail(qc, orgId, spaceId, evt)) return;

  for (const key of broadRunKeys(orgId, spaceId)) broad.schedule(key);

  if (scheduleId) {
    qc.invalidateQueries({ queryKey: scheduleKeys.runs(orgId, spaceId, scheduleId) });
    qc.invalidateQueries({ queryKey: scheduleKeys.detail(orgId, spaceId, scheduleId) });
    qc.invalidateQueries({ queryKey: scheduleKeys.list(orgId, spaceId) });
    // A list spanning spaces holds this space's schedules too.
    qc.invalidateQueries({ queryKey: scheduleKeys.list(orgId, ACROSS_SPACES) });
  }

  if (TERMINAL_RUN_STATUSES.has(status)) {
    qc.invalidateQueries({ queryKey: runKeys.inSpace(orgId, spaceId) });
    // A terminal run has finished writing its output files and memory (pinned slots, notes).
    void invalidatePaths(qc, ["/api/files", "/api/orgs/{orgId}/files"]);
    qc.invalidateQueries({ queryKey: persistenceKeys.all });
    void invalidatePaths(qc, ["/api/billing"]);
    // The integrations a conversation reached include its runs': no chat frame says a run ended.
    void invalidatePaths(qc, ["/api/orgs/{orgId}/chat/sessions/{id}/integrations"]);
  }
}

/**
 * The channels the caller can receive, never the `run_log` firehose; connections reach the cache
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

/** The organization stream's URL: the realtime routes take the organization and a role preview in the query. Exported for its test. */
export function orgStreamUrl(orgId: string, channels: string, viewAs: string | null): string {
  const query = new URLSearchParams({ orgId, channels });
  if (viewAs) query.set(VIEW_AS_QUERY, viewAs);
  return `/api/realtime/org?${query.toString()}`;
}

/**
 * The organization stream: one SSE subscription for every space the session reads. Uses fetch +
 * ReadableStream, NOT EventSource, to avoid Safari's uncontrolled auto-reconnect — do not
 * convert. The server ends it when the caller's grants may have moved; the reconnect recomputes
 * them and the gap is reconciled.
 */
function useOrgStream(channels: string | null) {
  const qc = useQueryClient();
  const orgId = useCurrentOrgId();
  // Like the org/space ids: else the stream keeps filling the cache with the other authority's rows.
  const viewAs = useViewAsHeader();
  const qcRef = useRef(qc);
  qcRef.current = qc;

  useEffect(() => {
    if (!orgId || !channels) return;

    const controller = new AbortController();
    const broad = createBroadInvalidator(() => qcRef.current);

    const backoff = streamBackoff(controller.signal);
    const reconciler = trackStreamGaps(() => qcRef.current, orgId, JSON.stringify([orgId, viewAs]));

    // One attempt: "refused" for an answer the server would repeat, "ended" on close; throws if transient.
    const connectOnce = async () => {
      const res = await fetch(orgStreamUrl(orgId, channels, viewAs), {
        credentials: "include",
        signal: controller.signal,
      });
      if (!res.ok || !res.body) {
        // A refused persona also ends the preview the banner still claims.
        await endPreviewIfRefused(res);
        if (!res.ok && !isRetryableStreamStatus(res.status)) return "refused" as const;
        throw new Error(`realtime stream unavailable (${res.status})`);
      }

      reconciler.connected(Date.now());

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      // Reset the backoff only once a frame arrives: a 200 followed by an immediate close
      // would otherwise re-hammer the endpoint at 1 req/s forever.
      let firstFrameSeen = false;

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;

        const { frames, buffer } = parseSseFrames(decoder.decode(value, { stream: true }), buf);
        buf = buffer;

        if (!firstFrameSeen && frames.length > 0) {
          firstFrameSeen = true;
          backoff.reset();
        }

        for (const { event, data } of frames) {
          if (event === "run_update" && data) {
            handleSSEMessage(qcRef.current, broad, orgId, data);
          } else if (event === "chat_session_update" && data) {
            handleChatSessionUpdate(qcRef.current, data);
          }
        }
      }
      return "ended" as const;
    };

    void reconnectUntilRefused(connectOnce, controller.signal, () => {
      reconciler.missed();
      return backoff.wait();
    });

    return () => {
      controller.abort();
      broad.dispose();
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
