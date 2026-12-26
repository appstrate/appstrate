// SPDX-License-Identifier: Apache-2.0

/**
 * Who may follow which realtime frames. One rule for every in-API consumer of
 * the fan-out in `services/realtime.ts`: the SSE routes (`routes/realtime.ts`)
 * and the MCP `start_run` progress (`modules/mcp/tools.ts`) both ask the
 * functions below, so a caller receives over either transport exactly what it
 * may read over HTTP.
 */

import { and, eq } from "drizzle-orm";
import type { Actor } from "@appstrate/connect";
import { canReadRuns } from "@appstrate/core/permissions";
import { getErrorMessage } from "@appstrate/core/errors";
import { db } from "@appstrate/db/client";
import { runs } from "@appstrate/db/schema";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import { REALTIME_CHANNELS } from "./realtime.ts";
import { runTranscriptWithheld, type TranscriptWithheld } from "./state/transcript.ts";
import { startTranscriptStream } from "./transcript-stream.ts";
import type { RealtimeChannel } from "./realtime.ts";
import { readableMessages, readsRun, type ResolveMessageReader } from "../lib/run-visibility.ts";
import { CHAT_READ_PERMISSION, type Permission } from "../lib/permissions.ts";
import type { SpaceScope } from "../lib/scope.ts";
import { logger } from "../lib/logger.ts";

/** The principal a realtime subscription answers to, in the space it streams. */
export interface RealtimeCaller {
  scope: SpaceScope;
  actor: Actor;
  /** Effective permissions in the streamed space (a key: ceiling ∩ creator). */
  permissions: ReadonlySet<string>;
  /** Does the caller's scope ceiling (a delegated credential's scopes) allow `permission`? */
  ceilingAllows: (permission: Permission) => boolean;
  /** Who it reads messages as (`messageReader`, `lib/named-run.ts`); absent, it reads none. */
  messageReader?: ResolveMessageReader;
}

const readsRuns = (caller: RealtimeCaller) => canReadRuns((p) => caller.permissions.has(p));

/**
 * Who may receive each channel: who may read its rows over HTTP — a run read
 * (RBAC spec §3.4), the `chat:read` grant of `/api/orgs/:orgId/chat/*`, the ceiling alone of
 * `GET /api/me/connections` (§7.1). Total, so no channel ships without a rule.
 */
const CHANNEL_REQUIREMENTS: Record<RealtimeChannel, (caller: RealtimeCaller) => boolean> = {
  run_update: readsRuns,
  run_metric: readsRuns,
  connection_update: (caller) => caller.ceilingAllows("integrations:read"),
  chat_session_update: (caller) => caller.permissions.has(CHAT_READ_PERMISSION),
};

/** The requested channels — every channel when none is requested — this caller may receive. */
export function subscribedChannels(
  caller: RealtimeCaller,
  requested: ReadonlySet<RealtimeChannel> | undefined,
): ReadonlySet<RealtimeChannel> {
  return new Set(
    [...(requested ?? REALTIME_CHANNELS)].filter((channel) =>
      CHANNEL_REQUIREMENTS[channel](caller),
    ),
  );
}

/** What a run id is to a caller: `absent`, no row in its space; `hidden`, a run it does not read. */
type RunVerdict = "run" | "message" | "hidden" | "absent";

/**
 * Does the caller's run read rule (RBAC spec §3.4) admit `runId`? A `hidden` run is refused like
 * the HTTP run routes refuse it (404). An `absent` one is not, by a stream of frames: opened the
 * moment a launch fires, it may precede the row, and the fan-out's run-read gate still filters
 * every frame of it, a message's included.
 */
export async function runReadVerdict(caller: RealtimeCaller, runId: string): Promise<RunVerdict> {
  const [row] = await db
    .select({
      id: runs.id,
      userId: runs.userId,
      endUserId: runs.endUserId,
      messageSessionId: runs.messageSessionId,
    })
    .from(runs)
    .where(
      and(
        eq(runs.id, runId),
        eq(runs.orgId, caller.scope.orgId),
        eq(runs.spaceId, caller.scope.spaceId),
      ),
    )
    .limit(1);
  if (!row) return "absent";
  if (readsRun(caller.permissions, caller.actor, row)) return "run";
  const messages = await readableMessages([row], caller.actor, caller.messageReader);
  return messages.has(row.id) ? "message" : "hidden";
}

/**
 * May this caller read `runId`'s transcript? A run read, and the run's read rule, as
 * `GET /api/runs/{id}` applies it: a run id with no row in the caller's space answers `false`.
 */
export async function mayReadRun(caller: RealtimeCaller, runId: string): Promise<boolean> {
  if (!readsRuns(caller)) return false;
  const verdict = await runReadVerdict(caller, runId);
  return verdict === "run" || verdict === "message";
}

/**
 * Deliver `runId`'s transcript entries to `onEntry`, from its first, until the returned function is
 * called or the run ends (the stream stops itself after its last entry), as the API serves them
 * (no provider state): the transcript stream's own order ({@link startTranscriptStream}), so no entry written before the follow started is missed. The
 * run's read rule ({@link mayReadRun}) is asked once, before anything is delivered; stopping
 * before it answered starts nothing. Every API instance LISTENs to the shared PostgreSQL, so the
 * entries arrive whichever instance stores them.
 */
export function followRunTranscript(
  caller: RealtimeCaller,
  runId: string,
  onEntry: (entry: PublicTranscriptEntry) => void,
  deps: {
    mayRead?: (caller: RealtimeCaller, runId: string) => Promise<boolean>;
    withheld?: (caller: RealtimeCaller, runId: string) => Promise<TranscriptWithheld>;
    start?: typeof startTranscriptStream;
  } = {},
): () => void {
  const mayRead = deps.mayRead ?? mayReadRun;
  const withheldFor =
    deps.withheld ??
    ((who: RealtimeCaller, id: string) => runTranscriptWithheld(who.scope, id, who.permissions));
  const start = deps.start ?? startTranscriptStream;
  let stopped = false;
  let stopStream: (() => Promise<void>) | undefined;
  void mayRead(caller, runId)
    .then(async (allowed) => {
      if (!allowed || stopped) return;
      const withheld = await withheldFor(caller, runId);
      if (stopped) return;
      const stop = await start({
        id: `run-transcript-${runId}-${crypto.randomUUID().slice(0, 8)}`,
        scope: { orgId: caller.scope.orgId },
        owner: { runId },
        withheld,
        afterId: undefined,
        send: (frame) => {
          if (frame.event === "entry" && !stopped) onEntry(frame.data);
        },
        drained: async () => {},
        onFailure: () => {
          logger.warn("realtime: run transcript follow stopped on a failed read", { runId });
        },
      });
      if (stopped) await stop();
      else stopStream = stop;
    })
    .catch((err: unknown) => {
      logger.warn("realtime: run transcript follow failed", { runId, error: getErrorMessage(err) });
    });
  return () => {
    stopped = true;
    void stopStream?.();
  };
}
