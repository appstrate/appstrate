// SPDX-License-Identifier: Apache-2.0

import { z } from "zod";
import { listenClient, type ListenClient } from "@appstrate/db/client";
import { ApiError } from "../lib/errors.ts";
import { logger } from "../lib/logger.ts";
import { MAX_STREAMS_PER_PRINCIPAL } from "../lib/realtime-limits.ts";
import { getErrorMessage } from "@appstrate/core/errors";
import type { TranscriptReadOwner } from "./state/transcript.ts";
import { TERMINAL_RUN_STATUSES } from "@appstrate/db/run-status";
import type { RunStatus } from "@appstrate/core/run-status";
import {
  runUpdateEventSchema,
  runMetricEventSchema,
  connectionUpdateEventSchema,
  chatSessionUpdateEventSchema,
  resourceChangeEventSchema,
  type RealtimeEvent,
} from "@appstrate/shared-types";

export type { RealtimeEvent };

type ConnectionUpdate = Extract<RealtimeEvent, { event: "connection_update" }>["data"];

/**
 * The frames of the user-level change feed (`GET /api/realtime/changes`). They reach
 * {@link ChangeSubscriber}s alone: no space-scoped stream can declare them, so the channel
 * requirements of `realtime-access.ts` never have to refuse them.
 */
export type ChangeFeedEvent = Extract<RealtimeEvent, { event: "resource_change" | "request_done" }>;

/** Every channel a space-scoped stream can carry (`ping` is transport-level, not a channel). */
export type RealtimeChannel = Exclude<RealtimeEvent, ChangeFeedEvent>["event"];

export const REALTIME_CHANNELS: readonly RealtimeChannel[] = [
  "run_update",
  "run_metric",
  "connection_update",
  "chat_session_update",
];

type Subscriber = {
  id: string;
  filter: {
    runId?: string;
    packageId?: string;
    orgId: string;
    spaceId: string;
    /**
     * Channels the subscriber declared interest in. `undefined` means "every
     * channel" — the historical behaviour, preserved so an existing client
     * (CLI, SDK, integrator) that never learned about the parameter keeps
     * receiving the full stream. A declared set only ever REMOVES frames the
     * subscriber would have thrown away client-side, so no consumer can lose
     * data it was actually reading.
     */
    channels?: ReadonlySet<RealtimeChannel>;
    /**
     * Actor identity for the `connection_update` channel. The trigger
     * fires for every connection of the org; the subscriber
     * forwards a row when it belongs to this actor (own connection).
     * Cross-actor shared-connection invalidations rely on the consumer
     * refetching from the server, so we don't need the shared/owner
     * tables here.
     */
    userId?: string;
    /**
     * Does the subscriber read every run of the streamed space? Without it the
     * run channels carry only the runs this principal launched. Required
     * rather than optional: the run gate refuses a subscriber it cannot place,
     * so every caller states the answer — an SSE stream from its principal's
     * `runs:read-all` grant, the in-process `run-wait` waker from the
     * visibility its route already checked.
     */
    readAll: boolean;
    /**
     * The stream follows one run its opener was let read as a message (`runReadVerdict`): without
     * it no frame of a message is delivered, whatever `readAll` opens.
     */
    message?: true;
  };
  send: (event: Exclude<RealtimeEvent, ChangeFeedEvent>) => void;
};

const subscribers = new Map<string, Subscriber>();

/** The channels the organization stream (`GET /api/orgs/{orgId}/realtime`) can carry. */
export const ORG_STREAM_CHANNELS = [
  "run_update",
  "chat_session_update",
] as const satisfies readonly RealtimeChannel[];

/**
 * What an organization stream may receive, read once when it opens and never patched: a change
 * that can move it ends the stream ({@link endStreams}).
 */
export interface OrgStreamGrants {
  /** The spaces whose runs the caller reads, each with its `runs:read-all` there. */
  runSpaces: ReadonlyMap<string, { readAll: boolean }>;
  channels: ReadonlySet<RealtimeChannel>;
}

/** One organization stream of one dashboard user. */
type OrgSubscriber = OrgStreamGrants & {
  id: string;
  orgId: string;
  userId: string;
  send: (event: Exclude<RealtimeEvent, ChangeFeedEvent>) => void;
};

const orgSubscribers = new Map<string, OrgSubscriber>();

/**
 * A change-feed stream: one dashboard user, across every org they belong to. `orgIds` follows
 * the user's memberships for the life of the stream: loaded when it opens, then kept current by
 * the `membership_change` channel ({@link handleMembershipChange}). `loading` is set while the
 * initial read runs and records the membership events seen meanwhile, which win over the read.
 */
type ChangeSubscriber = {
  id: string;
  userId: string;
  orgIds: Set<string>;
  loading: Map<string, "added" | "removed"> | null;
  /**
   * The frames addressed to the user while `loading`, in order, each with its org's membership as
   * the events seen so far tell it (`undefined`: the read decides). Sent once the read answered,
   * so a write made meanwhile still meets its echo, and its `request_done` stays behind it.
   */
  held: { event: ChangeFeedEvent; orgId: string | null; member: boolean | undefined }[];
  send: (event: ChangeFeedEvent) => void;
};

/** Send `event` to `sub` when it belongs to `orgId` (`null`: an event of the user's own); hold it while loading. */
function deliver(sub: ChangeSubscriber, event: ChangeFeedEvent, orgId: string | null): void {
  if (sub.loading) {
    const seen = orgId === null ? undefined : sub.loading.get(orgId);
    sub.held.push({ event, orgId, member: seen === undefined ? undefined : seen === "added" });
    return;
  }
  if (orgId === null || sub.orgIds.has(orgId)) sub.send(event);
}

const changeSubscribers = new Map<string, ChangeSubscriber>();

/**
 * Channel gate — the cheapest possible check, so it runs FIRST in every
 * fan-out loop (before the org/space/run comparisons and, critically, before
 * `JSON.stringify` in the subscriber's `send`).
 *
 * A subscriber with no declared channel set accepts everything.
 */
function accepts(sub: Subscriber, channel: RealtimeChannel): boolean {
  return sub.filter.channels === undefined || sub.filter.channels.has(channel);
}

/**
 * Cheap pre-gate: is ANY connected subscriber interested in this channel?
 *
 * When nobody is, we skip `JSON.parse` + Zod validation of the payload
 * entirely.
 *
 * This can only skip work that would have produced zero `send()` calls:
 * the per-subscriber loop below re-checks `accepts()` for each subscriber,
 * so a `true` here never widens fan-out.
 */
function anyAccepts(channel: RealtimeChannel): boolean {
  for (const sub of subscribers.values()) {
    if (accepts(sub, channel)) return true;
  }
  for (const sub of orgSubscribers.values()) {
    if (sub.channels.has(channel)) return true;
  }
  return false;
}

/**
 * Run-read gate (RBAC spec §3.4), applied to every run channel.
 *
 * `readAll` is the whole space; without it a principal receives only the frames
 * of the runs it launched (`user_id`). Strict: a frame whose `user_id` is NULL
 * (an end-user's run, or a row with no actor at all — no live launch path
 * writes one) reaches `readAll` subscribers alone.
 *
 * Closed by default: a subscriber that declares neither `readAll` nor an
 * identity to match the frame against is one this gate cannot place, so it
 * receives nothing. Every subscriber therefore says which of the two it is.
 *
 * A message's frames reach the one stream opened on it, never a stream of many runs.
 */
function readsRun(
  reader: Pick<Subscriber["filter"], "readAll" | "userId" | "message">,
  raw: Record<string, unknown>,
): boolean {
  if (raw.message_session_id !== null && !reader.message) return false;
  if (reader.readAll) return true;
  if (reader.userId !== undefined) return raw.user_id === reader.userId;
  return false;
}

/** Convert snake_case keys from PG NOTIFY to camelCase for API consistency. */
function snakeToCamel(obj: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    const camelKey = key.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
    result[camelKey] = value;
  }
  return result;
}

function handleRunUpdate(payload: string): void {
  try {
    const streamed = anyAccepts("run_update");
    if (!streamed && transcriptSubscribers.size === 0) return;
    const raw = JSON.parse(payload) as Record<string, unknown>;
    endRunTranscripts(raw);
    if (!streamed) return;
    const parsed = runUpdateEventSchema.safeParse(snakeToCamel(raw));
    if (!parsed.success) {
      logger.error("run_update payload failed schema validation", {
        issues: parsed.error.issues,
      });
      return;
    }
    for (const sub of subscribers.values()) {
      if (!accepts(sub, "run_update")) continue;
      if (sub.filter.orgId !== raw.org_id) continue;
      if (sub.filter.spaceId !== raw.space_id) continue;
      if (sub.filter.runId && sub.filter.runId !== raw.id) continue;
      if (sub.filter.packageId && sub.filter.packageId !== raw.package_id) continue;
      // Run-read gate: the payload carries both actor columns
      // (packages/db/src/notify.ts), so ownership is an exact match.
      if (!readsRun(sub.filter, raw)) continue;
      sub.send({ event: "run_update", data: parsed.data });
    }
    // Under the grant of the frame's OWN space alone, never a union (`runSpaces` is empty
    // unless `run_update` is one of the stream's channels).
    for (const sub of orgSubscribers.values()) {
      if (sub.orgId !== raw.org_id) continue;
      const grant = sub.runSpaces.get(raw.space_id as string);
      if (!grant || !readsRun({ readAll: grant.readAll, userId: sub.userId }, raw)) continue;
      sub.send({ event: "run_update", data: parsed.data });
    }
  } catch (err) {
    logger.error("Failed to parse run_update payload", {
      error: getErrorMessage(err),
    });
  }
}

// `run_metric` carries the running cumulative cost + token usage
// emitted by the event sink after each `appstrate.metric` event,
// throttled per run by the broadcaster. Routed to the same
// org/space/run/actor filters as `run_update` — no isolation rule of its
// own. Those filters are the ONLY gate for this channel; do not relax
// without updating the broadcaster payload contract.
function handleRunMetric(payload: string): void {
  try {
    if (!anyAccepts("run_metric")) return;
    const raw = JSON.parse(payload) as Record<string, unknown>;
    const parsed = runMetricEventSchema.safeParse(snakeToCamel(raw));
    if (!parsed.success) {
      logger.error("run_metric payload failed schema validation", {
        issues: parsed.error.issues,
      });
      return;
    }
    for (const sub of subscribers.values()) {
      if (!accepts(sub, "run_metric")) continue;
      if (sub.filter.orgId !== raw.org_id) continue;
      if (sub.filter.spaceId !== raw.space_id) continue;
      if (sub.filter.runId && sub.filter.runId !== raw.run_id) continue;
      if (sub.filter.packageId && sub.filter.packageId !== raw.package_id) continue;
      // Run-read gate: the broadcaster reads the run's actor into the payload
      // (RunMetricNotifyPayload), so cost and token frames follow the same
      // ownership rule as the run itself.
      if (!readsRun(sub.filter, raw)) continue;
      sub.send({ event: "run_metric", data: parsed.data });
    }
  } catch (err) {
    logger.error("Failed to parse run_metric payload", {
      error: getErrorMessage(err),
    });
  }
}

// `connection_update` carries every INSERT/UPDATE/DELETE on
// `integration_connections` so the dashboard can patch its caches in
// real time — the orange "Reconnection required" badge, the agent
// page's member picker verdict, the integration detail's connection
// row all read off React Query keys that this event invalidates.
//
// Tenant filter: the row's org, and its space unless it is org-scoped
// (`space_id` NULL), which reaches the owner in every space. The subscriber
// owns its actor identity (set at SSE auth time) so a member only sees their
// own rows.
function receivesConnection(sub: Subscriber, data: ConnectionUpdate): boolean {
  if (!accepts(sub, "connection_update")) return false;
  if (sub.filter.orgId !== data.orgId) return false;
  if (data.spaceId !== null && sub.filter.spaceId !== data.spaceId) return false;
  // Actor filter: only fan out rows the subscriber owns; a subscription
  // without an actor is skipped rather than leaked to.
  if (sub.filter.userId !== undefined) return data.userId === sub.filter.userId;
  return false;
}

function handleConnectionUpdate(payload: string): void {
  try {
    if (!anyAccepts("connection_update")) return;
    const raw = JSON.parse(payload) as Record<string, unknown>;
    const parsed = connectionUpdateEventSchema.safeParse(snakeToCamel(raw));
    if (!parsed.success) {
      logger.error("connection_update payload failed schema validation", {
        issues: parsed.error.issues,
      });
      return;
    }
    const data = parsed.data;
    for (const sub of subscribers.values()) {
      if (receivesConnection(sub, data)) sub.send({ event: "connection_update", data });
    }
  } catch (err) {
    logger.error("Failed to parse connection_update payload", {
      error: getErrorMessage(err),
    });
  }
}

// `chat_session_update` is an application-emitted change SIGNAL
// (packages/db/src/conversation-signal.ts): the payload carries
// only the owner identity, and the client refetches the session list.
// Chat sessions are strictly user-owned (org+user scoped, no space
// dimension), so fan-out gates on org + exact user match. End-user
// subscriptions never receive chat frames (chat has no end-user surface);
// subscriptions without an actor are skipped rather than leaked to.
function handleChatSessionUpdate(payload: string): void {
  try {
    if (transcriptSubscribers.size === 0 && !anyAccepts("chat_session_update")) return;
    const raw = JSON.parse(payload) as Record<string, unknown>;
    const parsed = chatSessionUpdateEventSchema.safeParse(snakeToCamel(raw));
    if (!parsed.success) {
      logger.error("chat_session_update payload failed schema validation", {
        issues: parsed.error.issues,
        raw,
      });
      return;
    }
    for (const sub of transcriptSubscribers.values()) {
      if (sub.orgId !== raw.org_id || !("chatSessionId" in sub.owner)) continue;
      if (sub.owner.chatSessionId === raw.session_id) sub.onConversationChanged?.();
    }
    for (const sub of subscribers.values()) {
      if (!accepts(sub, "chat_session_update")) continue;
      if (sub.filter.orgId !== raw.org_id) continue;
      if (sub.filter.userId === undefined || sub.filter.userId !== raw.user_id) continue;
      sub.send({ event: "chat_session_update", data: parsed.data });
    }
    // The caller's own sessions, in its org (`chat_session_update` needs `chat:read` there).
    for (const sub of orgSubscribers.values()) {
      if (!sub.channels.has("chat_session_update")) continue;
      if (sub.orgId !== raw.org_id || sub.userId !== raw.user_id) continue;
      sub.send({ event: "chat_session_update", data: parsed.data });
    }
  } catch (err) {
    logger.error("Failed to parse chat_session_update payload", {
      error: getErrorMessage(err),
    });
  }
}

/** `transcript_entry_insert` as the `notify_transcript_entry_insert` trigger emits it: ids only. */
const transcriptEntryInsertSchema = z.object({
  id: z.number().int(),
  org_id: z.string(),
  run_id: z.string().nullable(),
  chat_session_id: z.string().nullable(),
});

/**
 * A follower of one owner's stored entries: told the position of each entry appended, it reads the
 * row itself (an entry is far over a NOTIFY payload). Whoever registers one has already decided
 * the caller may read that owner.
 */
interface TranscriptSubscriber {
  id: string;
  orgId: string;
  owner: TranscriptReadOwner;
  onInsert: (entryId: number) => void;
  /** A run's follower: told once the run reaches a terminal status (a `run_update` NOTIFY). */
  onRunEnded?: () => void;
  /** A conversation's follower: told that its row changed, its head included (`chat_session_update`). */
  onConversationChanged?: () => void;
}

const transcriptSubscribers = new Map<string, TranscriptSubscriber>();

/**
 * Tell the followers of a run's transcript that it ended, when `raw` (a `run_update` payload) is
 * its terminal status. Delivered on the LISTEN connection that delivers the appends, in commit
 * order: every append committed before the terminal status was announced before this.
 */
function endRunTranscripts(raw: Record<string, unknown>): void {
  if (typeof raw.status !== "string" || !TERMINAL_RUN_STATUSES.has(raw.status as RunStatus)) {
    return;
  }
  for (const sub of transcriptSubscribers.values()) {
    if (sub.orgId !== raw.org_id || !("runId" in sub.owner)) continue;
    if (sub.owner.runId === raw.id) sub.onRunEnded?.();
  }
}

function handleTranscriptEntryInsert(payload: string): void {
  try {
    if (transcriptSubscribers.size === 0) return;
    const parsed = transcriptEntryInsertSchema.safeParse(JSON.parse(payload));
    if (!parsed.success) {
      logger.error("transcript_entry_insert payload failed schema validation", {
        issues: parsed.error.issues,
      });
      return;
    }
    const row = parsed.data;
    for (const sub of transcriptSubscribers.values()) {
      if (sub.orgId !== row.org_id) continue;
      const owned =
        "runId" in sub.owner
          ? row.run_id === sub.owner.runId
          : row.chat_session_id === sub.owner.chatSessionId;
      if (owned) sub.onInsert(row.id);
    }
  } catch (err) {
    logger.error("Failed to parse transcript_entry_insert payload", {
      error: getErrorMessage(err),
    });
  }
}

/** Register a follower of one owner's stored entries ({@link removeSubscriber} ends it). */
export function addTranscriptSubscriber(sub: TranscriptSubscriber): void {
  transcriptSubscribers.set(sub.id, sub);
}

/**
 * `resource_change` as the `notify_resource_change` trigger emits it (`packages/db/src/notify.ts`):
 * the client frame plus the routing the client never sees — the users it is addressed to (every
 * registered table has an audience; `null` would mean every member of the org).
 */
const resourceChangeNotifySchema = resourceChangeEventSchema.omit({ orgId: true }).extend({
  org_id: z.string(),
  user_ids: z.array(z.string()).nullable(),
});

// `resource_change`: a statement wrote resources of `type` in `org_id`. Delivered to the change
// feeds of the users it is addressed to (`user_ids`), or of every current member of that org when
// it names none, and only while they are members. The frame carries the org id so the client can
// tell which organization moved; no space or user id reaches it.
function handleResourceChange(payload: string): void {
  try {
    if (changeSubscribers.size === 0) return;
    const parsed = resourceChangeNotifySchema.safeParse(JSON.parse(payload));
    if (!parsed.success) {
      logger.error("resource_change payload failed schema validation", {
        issues: parsed.error.issues,
      });
      return;
    }
    const { org_id: orgId, user_ids: userIds, type, operation, ids } = parsed.data;
    const data = { type, orgId, operation, ids };
    for (const sub of changeSubscribers.values()) {
      if (userIds !== null && !userIds.includes(sub.userId)) continue;
      deliver(sub, { event: "resource_change", data }, orgId);
    }
  } catch (err) {
    logger.error("Failed to parse resource_change payload", { error: getErrorMessage(err) });
  }
}

/** `request_done` as the request-done middleware emits it (`middleware/request-done.ts`). */
const requestDoneNotifySchema = z.object({ request_id: z.string(), user_id: z.string() });

// `request_done`: a mutating request of `user_id` answered. Delivered to that user's change feeds
// alone. Sent after the request's writes committed, on the same LISTEN connection, so it reaches
// a stream after every `resource_change` frame those writes caused.
function handleRequestDone(payload: string): void {
  try {
    if (changeSubscribers.size === 0) return;
    const parsed = requestDoneNotifySchema.safeParse(JSON.parse(payload));
    if (!parsed.success) {
      logger.error("request_done payload failed schema validation", {
        issues: parsed.error.issues,
      });
      return;
    }
    const { request_id: requestId, user_id: userId } = parsed.data;
    for (const sub of changeSubscribers.values()) {
      if (sub.userId === userId) deliver(sub, { event: "request_done", data: { requestId } }, null);
    }
  } catch (err) {
    logger.error("Failed to parse request_done payload", { error: getErrorMessage(err) });
  }
}

/**
 * The credential a stream was opened with: its revocation ends the stream, and so does the moment
 * it stops authenticating on its own (`null`: never). No signal names a token, a signed bearer that
 * a module's auth strategy verified.
 */
export type StreamCredential = { expiresAt: Date | null } & (
  { kind: "session" | "api_key"; id: string } | { kind: "token" }
);

export const apiKeyCredential = (key: {
  keyId: string;
  expiresAt: Date | null;
}): StreamCredential => ({ kind: "api_key", id: key.keyId, expiresAt: key.expiresAt });

export const sessionCredential = (session: {
  id: string;
  expiresAt: Date | string;
}): StreamCredential => ({
  kind: "session",
  id: session.id,
  expiresAt: new Date(session.expiresAt),
});

/**
 * Who a stream answers for, as the signals that end streams judge it: the user whose grants it
 * carries (an API key's creator), the organization it reads (`null`: the change feed, which follows
 * every membership live), and the credential it was opened with. A stream is a realtime one, or an
 * answer of the Responses API, which has its caller judged again where a realtime one ends.
 */
export interface StreamIdentity {
  userId: string;
  orgId: string | null;
  credential: StreamCredential;
}

type EndSignal = (stream: StreamIdentity) => boolean;

const STREAM_LIMIT_RETRY_AFTER_SECONDS = 30;

/** `setTimeout` holds at most 2^31-1 ms; a credential expiring later ends the stream then. */
const MAX_TIMER_MS = 2 ** 31 - 1;

const openStreamsByPrincipal = new Map<string, number>();

/** Take one of the caller's stream slots, or refuse with 429; call the release once. */
export function acquireStreamSlot({ userId, credential }: StreamIdentity): () => void {
  const principal = credential.kind === "api_key" ? `apikey:${credential.id}` : userId;
  const held = openStreamsByPrincipal.get(principal) ?? 0;
  if (held >= MAX_STREAMS_PER_PRINCIPAL) {
    throw new ApiError({
      status: 429,
      code: "too_many_streams",
      title: "Too Many Streams",
      detail: `At most ${MAX_STREAMS_PER_PRINCIPAL} realtime streams and responses being awaited may be open at once for one user or API key; close one before opening another.`,
      retryAfter: STREAM_LIMIT_RETRY_AFTER_SECONDS,
    });
  }
  openStreamsByPrincipal.set(principal, held + 1);
  return () => {
    const left = openStreamsByPrincipal.get(principal)! - 1;
    if (left > 0) openStreamsByPrincipal.set(principal, left);
    else openStreamsByPrincipal.delete(principal);
  };
}

interface OpenStream {
  identity: StreamIdentity;
  close: () => void;
  expiry: ReturnType<typeof setTimeout> | undefined;
}

/** The open streams, by subscriber id. In-process subscribers (`run-wait`) are not streams. */
const streams = new Map<string, OpenStream>();

function endStream(id: string, { close, expiry }: OpenStream): void {
  clearTimeout(expiry);
  streams.delete(id);
  close();
}

/** One log per stream being authorized: every end signal received since its first read. */
const authorizing = new Set<EndSignal[]>();

/** End every stream `matches` names, and every stream being authorized that it will name. */
function endStreams(matches: EndSignal): void {
  for (const log of authorizing) log.push(matches);
  for (const [id, stream] of streams) {
    if (matches(stream.identity)) endStream(id, stream);
  }
}

/** A signal was lost or unreadable: no stream can trust what it was authorized with. */
function endEveryStream(reason: string): void {
  logger.warn("Ending every open stream", { reason, count: streams.size });
  endStreams(() => true);
}

/**
 * Start authorizing a stream, BEFORE its first read of a credential or a grant: a signal received
 * from now on that names the stream's identity ends it as soon as it opens, so a revocation
 * committed while the route reads is not lost. Every call is followed by `open` or `abandon`.
 */
export function beginStreamAuthorization(): {
  /**
   * Register the stream until {@link removeSubscriber}: `close` is called once, by a signal that
   * names it or when its credential expires. `false` when a signal received meanwhile named it
   * (`close` is not kept).
   */
  open: (id: string, identity: StreamIdentity, close: () => void) => boolean;
  abandon: () => void;
} {
  const log: EndSignal[] = [];
  authorizing.add(log);
  return {
    open(id, identity, close) {
      authorizing.delete(log);
      if (log.some((matches) => matches(identity))) return false;
      const { expiresAt } = identity.credential;
      const stream: OpenStream = { identity, close, expiry: undefined };
      if (expiresAt) {
        const left = Math.min(expiresAt.getTime() - Date.now(), MAX_TIMER_MS);
        stream.expiry = setTimeout(() => endStream(id, stream), left);
      }
      streams.set(id, stream);
      return true;
    },
    abandon() {
      authorizing.delete(log);
    },
  };
}

/** `membership_change` as the `notify_membership_change` trigger emits it. */
const membershipChangeNotifySchema = z.object({
  user_id: z.string(),
  org_id: z.string(),
  op: z.enum(["added", "removed", "role_changed"]),
});

// `membership_change`: a user gained, lost or changed role in an org. Ends that user's space and
// organization streams there. A gain or loss is also applied to every change feed of that user,
// in commit order with the `resource_change` frames of later writes, so a frame following a
// membership is judged against it. A feed still loading its memberships records the event, which
// then wins over the read ({@link addLoadingChangeSubscriber}).
export function handleMembershipChange(payload: string): void {
  try {
    const parsed = membershipChangeNotifySchema.safeParse(JSON.parse(payload));
    if (!parsed.success) {
      logger.error("membership_change payload failed schema validation", {
        issues: parsed.error.issues,
      });
      endEveryStream("unreadable membership_change");
      return;
    }
    const { user_id: userId, org_id: orgId, op } = parsed.data;
    endStreams((stream) => stream.orgId === orgId && stream.userId === userId);
    if (op === "role_changed") return;
    for (const sub of changeSubscribers.values()) {
      if (sub.userId !== userId) continue;
      if (op === "added") sub.orgIds.add(orgId);
      else sub.orgIds.delete(orgId);
      sub.loading?.set(orgId, op);
    }
  } catch (err) {
    logger.error("Failed to parse membership_change payload", { error: getErrorMessage(err) });
    endEveryStream("unreadable membership_change");
  }
}

/** `authz_change` as the `notify_authz_change` trigger emits it: `null` names every member. */
const authzChangeNotifySchema = z.object({
  org_id: z.string(),
  user_ids: z.array(z.string()).nullable(),
});

// `authz_change`: a committed statement may have moved grants in `org_id` (`AUTHZ_TABLES`). Ends
// the space and organization streams there of the users named. The change feed reads no grant.
function handleAuthzChange(payload: string): void {
  try {
    const parsed = authzChangeNotifySchema.safeParse(JSON.parse(payload));
    if (!parsed.success) {
      logger.error("authz_change payload failed schema validation", {
        issues: parsed.error.issues,
      });
      endEveryStream("unreadable authz_change");
      return;
    }
    const { org_id: orgId, user_ids: userIds } = parsed.data;
    endStreams(
      (stream) => stream.orgId === orgId && (userIds === null || userIds.includes(stream.userId)),
    );
  } catch (err) {
    logger.error("Failed to parse authz_change payload", { error: getErrorMessage(err) });
    endEveryStream("unreadable authz_change");
  }
}

/** `credential_revoked` as the `notify_credential_revoked` trigger emits it. */
const credentialRevokedNotifySchema = z.object({
  kind: z.enum(["session", "api_key"]),
  ids: z.array(z.string()),
});

// `credential_revoked`: sessions deleted (sign-out, revocation) or API keys revoked or deleted.
// Ends every stream opened with one of them; its client's reconnection is refused.
function handleCredentialRevoked(payload: string): void {
  try {
    const parsed = credentialRevokedNotifySchema.safeParse(JSON.parse(payload));
    if (!parsed.success) {
      logger.error("credential_revoked payload failed schema validation", {
        issues: parsed.error.issues,
      });
      endEveryStream("unreadable credential_revoked");
      return;
    }
    const { kind, ids } = parsed.data;
    endStreams((stream) => stream.credential.kind === kind && ids.includes(stream.credential.id));
  } catch (err) {
    logger.error("Failed to parse credential_revoked payload", { error: getErrorMessage(err) });
    endEveryStream("unreadable credential_revoked");
  }
}

/** Every PG channel the fan-out listens on, with the handler installed for it. */
const LISTEN_SPECS: Record<string, (payload: string) => void> = {
  run_update: handleRunUpdate,
  transcript_entry_insert: handleTranscriptEntryInsert,
  run_metric: handleRunMetric,
  connection_update: handleConnectionUpdate,
  chat_session_update: handleChatSessionUpdate,
  resource_change: handleResourceChange,
  membership_change: handleMembershipChange,
  request_done: handleRequestDone,
  authz_change: handleAuthzChange,
  credential_revoked: handleCredentialRevoked,
};

/** One installation: the in-flight (or settled) init, and the channels `listen` resolved for. */
type RealtimeInitState = { promise: Promise<void> | null; installed: Set<string> };

const initState: RealtimeInitState = { promise: null, installed: new Set() };

async function installChannels(
  listen: ListenClient["listen"],
  installed: Set<string>,
): Promise<void> {
  for (const [channel, handler] of Object.entries(LISTEN_SPECS)) {
    if (installed.has(channel)) continue;
    // Marked only AFTER the ack: flagging first loses the retry, and
    // re-listening a resolved channel doubles the fan-out.
    // A channel re-subscribed after a dropped connection lost what was sent meanwhile (a frame, a
    // grant change, a revocation): every stream ends, and its client reconnects and resyncs.
    await listen(channel, handler, () => endEveryStream(`${channel} re-subscribed`));
    installed.add(channel);
  }
  logger.info("Realtime LISTEN channels initialized", { channels: installed.size });
}

/**
 * Install the PG LISTEN channels the realtime fan-out reads. Concurrent callers
 * share the in-flight promise; a rejection drops it so the next call retries only
 * the missing channels. `listen` and the state are injected in tests.
 */
export function initRealtime(
  listen: ListenClient["listen"] = listenClient.listen,
  state: RealtimeInitState = initState,
): Promise<void> {
  state.promise ??= installChannels(listen, state.installed).catch((err: unknown) => {
    state.promise = null;
    throw err;
  });
  return state.promise;
}

/** Is every LISTEN channel installed? Read by `/health` (`checks.realtime`). */
export function realtimeReady(): boolean {
  return initState.installed.size === Object.keys(LISTEN_SPECS).length;
}

export function addSubscriber(sub: Subscriber): void {
  subscribers.set(sub.id, sub);
}

/**
 * Register a change feed BEFORE reading its memberships, then read them: a membership event
 * landing while the read runs is applied to the feed and recorded, and the read's result is
 * merged with the events winning — `orgIds = loaded ∪ added − removed`. Registering after the
 * read would lose an event committed between the two. The frames arriving meanwhile are held,
 * then sent in order, each judged by the membership of its moment. A failed read unregisters the
 * feed.
 */
export async function addLoadingChangeSubscriber(
  sub: { id: string; userId: string; send: (event: ChangeFeedEvent) => void },
  loadOrgIds: () => Promise<Iterable<string>>,
): Promise<void> {
  const loading = new Map<string, "added" | "removed">();
  const registered: ChangeSubscriber = { ...sub, orgIds: new Set(), loading, held: [] };
  changeSubscribers.set(sub.id, registered);
  let loaded: Set<string>;
  try {
    loaded = new Set(await loadOrgIds());
  } catch (err) {
    changeSubscribers.delete(sub.id);
    throw err;
  }
  for (const orgId of loaded) {
    if (loading.get(orgId) !== "removed") registered.orgIds.add(orgId);
  }
  registered.loading = null;
  const held = registered.held;
  registered.held = [];
  for (const { event, orgId, member } of held) {
    if (orgId === null || (member ?? loaded.has(orgId))) registered.send(event);
  }
}

/** Register an organization stream with the grants its route read. */
export function addOrgSubscriber(sub: OrgSubscriber): void {
  orgSubscribers.set(sub.id, sub);
}

/** Unregister a subscriber of any kind (their ids never collide: each is a fresh UUID). */
export function removeSubscriber(id: string): void {
  subscribers.delete(id);
  changeSubscribers.delete(id);
  orgSubscribers.delete(id);
  transcriptSubscribers.delete(id);
  clearTimeout(streams.get(id)?.expiry);
  streams.delete(id);
}

/**
 * Test-only introspection — number of registered subscribers.
 *
 * Used to assert that a stream dropped for backpressure actually
 * unregisters (the drop happens inside the route's stream closure, whose
 * subscriber id is generated internally). Compare a delta, not an absolute:
 * the whole test process shares this map.
 */
export function activeSubscriberCount(): number {
  return (
    subscribers.size + changeSubscribers.size + orgSubscribers.size + transcriptSubscribers.size
  );
}
