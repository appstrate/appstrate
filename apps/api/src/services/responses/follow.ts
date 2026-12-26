// SPDX-License-Identifier: Apache-2.0

/**
 * A run read as a response: as it stands, or followed to its end. The reads are those of the run
 * routes, for the caller the {@link RunReader} speaks for.
 */

import { getErrorMessage } from "@appstrate/core/errors";
import { toPublicTranscriptEntry, type TranscriptStreamFrame } from "@appstrate/core/transcript";
import { TERMINAL_RUN_STATUSES } from "@appstrate/db/run-status";
import type { EnrichedRun } from "@appstrate/shared-types";
import { logger } from "../../lib/logger.ts";
import type { SpaceScope } from "../../lib/scope.ts";
import { handedOverCalls } from "../client-tool-results.ts";
import { waitForRunTerminal } from "../run-wait.ts";
import { listServedEntries, type TranscriptWithheld } from "../state/transcript.ts";
import { startTranscriptStream } from "../transcript-stream.ts";
import { projectOutput } from "./items.ts";
import { toResponse } from "./response.ts";
import type { ResponseEvent, ResponseEventName, ResponseObject } from "./schema.ts";

const PAGE_SIZE = 200;

/** Before the live transcript is opened again after a failed read. */
const RESUME_MS = 2_000;

/** The messages a run was given are no part of its output. */
const NO_OUTPUT: TranscriptWithheld = new Set(["system", "user"]);

/** What one caller may read of one run. */
export interface RunReader {
  runId: string;
  scope: SpaceScope;
  /** The run, or null when the caller may not read it. */
  readRun(): Promise<EnrichedRun | null>;
}

/** The stored entries after `afterId`, the last one given. */
async function* storedEntries({ runId, scope }: RunReader, afterId?: number) {
  for (;;) {
    const page = { afterId, limit: PAGE_SIZE };
    const entries = await listServedEntries({ orgId: scope.orgId }, { runId }, page, NO_OUTPUT);
    yield* entries;
    if (entries.length < PAGE_SIZE) return;
    afterId = Number(entries.at(-1)!.id);
  }
}

/** The response as it stands, or null when the caller may not read the run. */
export async function readResponse(
  reader: RunReader,
  background?: boolean,
): Promise<ResponseObject | null> {
  // The run first: an ended one has all its entries stored.
  const run = await reader.readRun();
  if (!run) return null;
  const projection = projectOutput(run.id);
  for await (const entry of storedEntries(reader)) projection.entry(entry);
  if (TERMINAL_RUN_STATUSES.has(run.status)) {
    projection.finish(run.result, await handedOverCalls(reader.scope, run));
  }
  return toResponse(run, projection.output(), background);
}

/** Resolves once the run has ended, however long it lasts, or `signal` aborts. */
export function runEnd({ runId, scope }: RunReader, signal: AbortSignal): Promise<void> {
  // The longest timer there is (24 days), past what any run may last. No `identity`: its waiter cap
  // answers at once with a run in progress, which this wait may not.
  return waitForRunTerminal({ runId, scope, timeoutMs: 2 ** 31 - 1, signal });
}

const LAST_EVENT = {
  completed: "response.completed",
  failed: "response.failed",
  // The format has no event for a cancelled response; its `status` says so.
  cancelled: "response.incomplete",
} as const satisfies Partial<Record<ResponseObject["status"], ResponseEventName>>;

/**
 * Send the response from its creation to its end. The text comes from the live transcript, which any
 * instance broadcasts; the end comes from the run's status, so a lost broadcast delays the text and
 * loses none: what was not sent live is read from the store before the last event.
 */
export async function streamResponse(
  reader: RunReader,
  options: {
    /** The run as it was launched, or as the request that launched it finds it again. */
    run: EnrichedRun;
    background: boolean;
    send: (event: ResponseEvent) => void;
    /** Resolves once what was sent is read: the stored transcript is paged at the client's pace. */
    drained: () => Promise<void>;
    /** Aborted when the answer stops before its end. */
    signal: AbortSignal;
    /** The live transcript; the platform's unless a test injects another. */
    openLive?: typeof startTranscriptStream;
  },
): Promise<void> {
  const { run, background, send, drained, signal, openLive = startTranscriptStream } = options;
  const opening: ResponseObject = {
    ...toResponse(run, [], background),
    status: run.status === "pending" ? "queued" : "in_progress",
    completed_at: null,
    usage: null,
    error: null,
  };
  send({ type: "response.created", response: opening });
  let begun = false;
  const begin = () => {
    if (begun) return;
    begun = true;
    send({ type: "response.in_progress", response: { ...opening, status: "in_progress" } });
  };
  if (run.status !== "pending") begin();

  const projection = projectOutput(run.id, send);
  let lastEntry: number | undefined;
  const take = (frame: TranscriptStreamFrame) => {
    begin();
    if (frame.event === "entry") {
      lastEntry = Number(frame.data.id);
      projection.entry(frame.data);
    } else if (frame.event !== "end" && frame.event !== "ping") projection.live(frame);
  };

  const live = new AbortController();
  const followLive = async () => {
    while (!live.signal.aborted) {
      const failed = Promise.withResolvers<void>();
      live.signal.addEventListener("abort", () => failed.resolve(), { once: true });
      try {
        await openLive({
          id: `response-${run.id}-${crypto.randomUUID().slice(0, 8)}`,
          scope: { orgId: reader.scope.orgId },
          owner: { runId: run.id },
          withheld: NO_OUTPUT,
          afterId: lastEntry,
          send: take,
          drained,
          signal: live.signal,
          onFailure: failed.resolve,
        });
        await failed.promise;
      } catch (err) {
        logger.warn("Response stream: the live transcript could not be opened", {
          runId: run.id,
          error: getErrorMessage(err),
        });
      }
      if (!live.signal.aborted) await Bun.sleep(RESUME_MS);
    }
  };
  void followLive();
  await runEnd(reader, signal);
  live.abort();
  if (signal.aborted) return;

  const ended = await reader.readRun();
  if (!ended) throw new Error("The run was deleted");
  for await (const entry of storedEntries(reader, lastEntry)) {
    take({ event: "entry", data: toPublicTranscriptEntry(entry) });
    await drained();
  }
  begin();
  projection.finish(ended.result, await handedOverCalls(reader.scope, ended));
  const response = toResponse(ended, projection.output(), background);
  send({ type: LAST_EVENT[response.status as keyof typeof LAST_EVENT], response });
}
