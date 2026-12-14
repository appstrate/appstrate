// SPDX-License-Identifier: Apache-2.0

import { z } from "zod";
import { listenClient, type ListenClient } from "@appstrate/db/client";
import { logger } from "../lib/logger.ts";
import { getErrorMessage } from "@appstrate/core/errors";
import {
  runUpdateEventSchema,
  runLogEventSchema,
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
  "run_log",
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
    isAdmin?: boolean;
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
     * tables here. Either `userId` or `endUserId` is set, never both.
     */
    userId?: string;
    endUserId?: string;
    /**
     * Does the subscriber read every run of the streamed space? Without it the
     * run channels carry only the runs this principal launched. Required
     * rather than optional: the run gate refuses a subscriber it cannot place,
     * so every caller states the answer — an SSE stream from its principal's
     * `runs:read-all` grant, the in-process `run-wait` waker from the
     * visibility its route already checked.
     */
    readAll: boolean;
  };
  send: (event: Exclude<RealtimeEvent, ChangeFeedEvent>) => void;
};

const subscribers = new Map<string, Subscriber>();

/**
 * A change-feed stream: one dashboard user, across every org they belong to. `orgIds` is the
 * user's memberships when the stream opened — a membership gained later shows on the next
 * connection, one lost stops nothing before it (a frame names resources, never their content).
 */
type ChangeSubscriber = {
  id: string;
  userId: string;
  orgIds: ReadonlySet<string>;
  send: (event: ChangeFeedEvent) => void;
};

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
 * entirely — which is the whole point for `run_log`, whose NOTIFY payload
 * carries up to 6 KB of log `data` per row and used to be parsed and
 * validated on every insert even when every open stream discarded it.
 *
 * This can only skip work that would have produced zero `send()` calls:
 * the per-subscriber loop below re-checks `accepts()` for each subscriber,
 * so a `true` here never widens fan-out.
 */
function anyAccepts(channel: RealtimeChannel): boolean {
  for (const sub of subscribers.values()) {
    if (accepts(sub, channel)) return true;
  }
  return false;
}

/**
 * Run-read gate (RBAC spec §3.4), applied to every run channel.
 *
 * `readAll` is the whole space; without it a principal receives only the frames
 * of the runs it launched — `user_id` for a dashboard session or an API key,
 * `end_user_id` for an end-user. Strict: a frame whose actor column is NULL (an
 * end-user's run seen from a dashboard stream, or a row with no actor at all —
 * no live launch path writes one) reaches `readAll` subscribers alone.
 *
 * Closed by default: a subscriber that declares neither `readAll` nor an
 * identity to match the frame against is one this gate cannot place, so it
 * receives nothing. Every subscriber therefore says which of the two it is.
 */
function readsRun(sub: Subscriber, raw: Record<string, unknown>): boolean {
  if (sub.filter.readAll) return true;
  if (sub.filter.endUserId !== undefined) return raw.end_user_id === sub.filter.endUserId;
  if (sub.filter.userId !== undefined) return raw.user_id === sub.filter.userId;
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
    if (!anyAccepts("run_update")) return;
    const raw = JSON.parse(payload) as Record<string, unknown>;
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
      if (!readsRun(sub, raw)) continue;
      sub.send({ event: "run_update", data: parsed.data });
    }
  } catch (err) {
    logger.error("Failed to parse run_update payload", {
      error: getErrorMessage(err),
    });
  }
}

function handleRunLogInsert(payload: string): void {
  try {
    // The firehose. Every `run_logs` INSERT lands here; when no open stream
    // declared the `run_log` channel we drop it before paying for the parse.
    if (!anyAccepts("run_log")) return;
    const raw = JSON.parse(payload) as Record<string, unknown>;
    const parsed = runLogEventSchema.safeParse(snakeToCamel(raw));
    if (!parsed.success) {
      logger.error("run_log payload failed schema validation", {
        issues: parsed.error.issues,
      });
      return;
    }
    for (const sub of subscribers.values()) {
      if (!accepts(sub, "run_log")) continue;
      if (sub.filter.orgId !== raw.org_id) continue;
      if (sub.filter.spaceId !== raw.space_id) continue;
      if (sub.filter.runId && sub.filter.runId !== raw.run_id) continue;
      if (!sub.filter.isAdmin && raw.level === "debug") continue;
      // Run-read gate: `notify_run_log_insert()` resolves the run's actor
      // alongside its space, so a log frame is gated exactly like the
      // `run_update` frame of the same run — one uniform rule across the three
      // run channels, rather than this one dropping every frame for want of an
      // actor in its payload.
      if (!readsRun(sub, raw)) continue;
      sub.send({ event: "run_log", data: parsed.data });
    }
  } catch (err) {
    logger.error("Failed to parse run_log_insert payload", {
      error: getErrorMessage(err),
    });
  }
}

// `run_metric` carries the running cumulative cost + token usage
// emitted by the event sink after each `appstrate.metric` event,
// throttled per run by the broadcaster. Routed to the same
// org/space/run/actor filters as `run_update` and `run_log_insert`
// — no isolation rule of its own. Those filters are the ONLY gate for
// this channel; do not relax without updating the broadcaster payload
// contract.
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
      if (!readsRun(sub, raw)) continue;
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
  if (sub.filter.endUserId !== undefined) return data.endUserId === sub.filter.endUserId;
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

// `chat_session_update` is a space-emitted change SIGNAL from the
// chat module (packages/module-chat/src/realtime.ts): the payload carries
// only the owner identity, and the client refetches the session list.
// Chat sessions are strictly user-owned (org+user scoped, no space
// dimension), so fan-out gates on org + exact user match. End-user
// subscriptions never receive chat frames (chat has no end-user surface);
// subscriptions without an actor are skipped rather than leaked to.
function handleChatSessionUpdate(payload: string): void {
  try {
    if (!anyAccepts("chat_session_update")) return;
    const raw = JSON.parse(payload) as Record<string, unknown>;
    const parsed = chatSessionUpdateEventSchema.safeParse(snakeToCamel(raw));
    if (!parsed.success) {
      logger.error("chat_session_update payload failed schema validation", {
        issues: parsed.error.issues,
        raw,
      });
      return;
    }
    for (const sub of subscribers.values()) {
      if (!accepts(sub, "chat_session_update")) continue;
      if (sub.filter.orgId !== raw.org_id) continue;
      if (sub.filter.userId === undefined || sub.filter.userId !== raw.user_id) continue;
      sub.send({ event: "chat_session_update", data: parsed.data });
    }
  } catch (err) {
    logger.error("Failed to parse chat_session_update payload", {
      error: getErrorMessage(err),
    });
  }
}

/**
 * `resource_change` as the `notify_resource_change` trigger emits it (`packages/db/src/notify.ts`):
 * the client frame plus the routing the client never sees — the row's org and, for a table with
 * an audience, the users it is addressed to.
 */
const resourceChangeNotifySchema = resourceChangeEventSchema.extend({
  org_id: z.string(),
  user_ids: z.array(z.string()).nullable(),
});

// `resource_change`: a statement wrote resources of `type` in `org_id`. Delivered to the change
// feed of every member of that org — membership as captured when the stream opened — and, when
// the table names an audience (`user_ids`), to those users alone. The frame leaves without its
// routing: no org, space or user id reaches the client.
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
    const { org_id: orgId, user_ids: userIds, type, op, ids } = parsed.data;
    const data = { type, op, ids };
    for (const sub of changeSubscribers.values()) {
      if (!sub.orgIds.has(orgId)) continue;
      if (userIds !== null && !userIds.includes(sub.userId)) continue;
      sub.send({ event: "resource_change", data });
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
      if (sub.userId === userId) sub.send({ event: "request_done", data: { requestId } });
    }
  } catch (err) {
    logger.error("Failed to parse request_done payload", { error: getErrorMessage(err) });
  }
}

/** Every PG channel the fan-out listens on, with the handler installed for it. */
const LISTEN_SPECS: Record<string, (payload: string) => void> = {
  run_update: handleRunUpdate,
  run_log_insert: handleRunLogInsert,
  run_metric: handleRunMetric,
  connection_update: handleConnectionUpdate,
  chat_session_update: handleChatSessionUpdate,
  resource_change: handleResourceChange,
  request_done: handleRequestDone,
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
    await listen(channel, handler);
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

export function addChangeSubscriber(sub: ChangeSubscriber): void {
  changeSubscribers.set(sub.id, sub);
}

/** Unregister a subscriber of either kind (their ids never collide: each is a fresh UUID). */
export function removeSubscriber(id: string): void {
  subscribers.delete(id);
  changeSubscribers.delete(id);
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
  return subscribers.size + changeSubscribers.size;
}
